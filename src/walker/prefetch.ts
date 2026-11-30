import {type File, getChildren, getKnownKind} from '../file.js';
import {Heap} from './heap.js';
import {byName, type Walk} from './walk.js';

// Prefetching for the async walk, and why
//
// The async walk (async.ts) visits entries in order, but walking in order on
// its own is slow, as each directory would wait on its read. So work is
// started ahead of the walk, within two limits:
//
// - WINDOW: within a directory, the siblings after the one being walked are
//   visited early, starting their stats, predicates and reads. See StartAhead.
// - READ_AHEAD: across the tree, directories further on are read early.
//   See DirectoryReader.
//
// Directories are read ahead in the order the walk will reach them, using
// each one's Position and a heap. This order matters, and simpler orders were
// measured and found slow. Node queues reads, so a read the walk needs now
// waits behind every read started before it. Reading ahead among siblings only
// lost the concurrency of reading the tree at once (about 30% slower than
// reading it all, unbounded). Reading ahead in the order reads finished was
// worse: the walk's reads waited behind reads for far-off directories, and it
// was only fast once READ_AHEAD exceeded the number of directories in the tree.
// In walk order, a READ_AHEAD of 32 is enough to match unbounded reading.
//
// So before changing the order of reads, measure it with `npm run bench`, on
// trees both deep and wide.
//
// Work started ahead can fail, or be abandoned, before the walk reaches it.
// prefetch() stops those failures being reported as unhandled, and an aborted
// walk starts no new reads.

// How many siblings are visited ahead of the one being walked. Visiting starts
// the I/O an entry needs: a directory's read, a link's stat or a predicate's.
// Each level of the walk has its own window, so the work in flight is bounded
// by this times the depth.
export const WINDOW = 64;

// How many more directories can be read ahead of the walk, beyond those in
// its windows, and not yet walked
const READ_AHEAD = 64;

// Work started ahead of the walk may fail before the walk reaches it, and
// later awaits still see the failure. Until then, Node would otherwise report
// it as unhandled.
export function prefetch<T>(pending: Promise<T>): Promise<T> {
  pending.catch(() => {});
  return pending;
}

// Starts work for items ahead of the one being taken: taking an item first
// starts those up to `size` after it. Nothing is started until asked for, so a
// walk that stops early starts nothing more.
//
// A generator would read better, but resuming one per entry measured ~8%
// slower over the benchmark tree, as did a hand-written iterator.
export class StartAhead<T, R> {
  readonly #items: readonly T[];
  readonly #size: number;
  readonly #start: (item: T) => R;
  readonly #started: (R | undefined)[] = [];
  #next = 0;

  constructor(items: readonly T[], size: number, start: (item: T) => R) {
    this.#items = items;
    this.#size = size;
    this.#start = start;
  }

  // Items are taken in order, each once
  take(index: number): R {
    for (const end = Math.min(index + this.#size, this.#items.length); this.#next < end; this.#next++) {
      this.#started[this.#next] = this.#start(this.#items[this.#next]);
    }
    const started = this.#started[index]!;
    this.#started[index] = undefined;
    return started;
  }
}

// Where an entry comes in the walk: the index of each directory on the way to
// it, then its own, among siblings in name order
type Position = number[];

// Compared index by index, positions give walk order: depth first, in name order
function precedes(a: Position, b: Position): boolean {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i];
    }
  }
  return a.length < b.length;
}

type Found = {dir: File; depth: number; position: Position};

// What the reader needs to know of the walk: which directories it will walk
export type WalkScope = Pick<Walk, 'canDescend' | 'shouldSkipDirectory'>;

// Reads directories for the walk, and ahead of it, in the order the walk will
// reach them. Reads are queued, so one read out of order would hold up the
// walk behind the rest.
export class DirectoryReader {
  readonly #scope: WalkScope;
  readonly #signal?: AbortSignal;
  // Read or being read, and not yet taken by the walk
  readonly #reads = new Map<File, Promise<File[]>>();
  // Found but not yet read
  readonly #found = new Heap<Found>((a, b) => precedes(a.position, b.position));
  // Of directories, and links that may be, for when the walk reads them
  readonly #positions = new WeakMap<File, Position>();
  readonly #taken = new WeakSet<File>();

  constructor(scope: WalkScope, signal?: AbortSignal) {
    this.#scope = scope;
    this.#signal = signal;
  }

  // The directory's children in name order, read ahead if it was reached
  read(dir: File, depth: number): Promise<File[]> {
    this.#taken.add(dir);
    const read = this.#reads.get(dir) ?? this.#start({dir, depth, position: this.#positions.get(dir) ?? []});
    this.#reads.delete(dir);
    this.#readAhead();
    return read;
  }

  #start({dir, depth, position}: Found): Promise<File[]> {
    return prefetch(getChildren(dir).then((children) => {
      children.sort(byName);
      this.#find(children, depth + 1, position);
      return children;
    }));
  }

  // Links are left to the walk, which needs a stat to know if they're directories
  #find(children: File[], depth: number, parent: Position): void {
    if (!this.#scope.canDescend(depth)) {
      return;
    }
    children.forEach((child, i) => {
      const kind = getKnownKind(child);
      if (kind && !kind.isDirectory()) {
        return;
      }
      const position = [...parent, i];
      this.#positions.set(child, position);
      if (kind && !this.#scope.shouldSkipDirectory(child)) {
        this.#found.push({dir: child, depth, position});
      }
    });
    this.#readAhead();
  }

  #readAhead(): void {
    if (this.#signal?.aborted) {
      return;
    }
    while (this.#reads.size < READ_AHEAD && this.#found.size > 0) {
      const found = this.#found.pop()!;
      if (!this.#taken.has(found.dir)) {
        this.#reads.set(found.dir, this.#start(found));
      }
    }
  }
}
