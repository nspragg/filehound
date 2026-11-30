import * as fsp from 'node:fs/promises';
import {File, getKnownKind} from '../file.js';
import type {FilePredicate} from '../matchers.js';
import {DirectoryReader, prefetch, StartAhead, WINDOW} from './prefetch.js';
import {ancestorsOf, assertDirectory, createPathError, EntryType, typeOf, Walk, type WalkOptions} from './walk.js';

// The async walk yields matches in batches, in the same order as the sync walk:
// depth first, with siblings in name order. Whoever reads the batches sets the
// pace, so the walk can't run ahead without limit, and stops when they stop.
//
// The walk itself is written as if in order, one entry at a time. The work
// that makes it fast, started ahead of it, is in prefetch.ts. The walk meets
// that work in two places: walkChildren visits siblings through StartAhead,
// and visiting a directory asks the DirectoryReader for its children.

// The rules of a walk, plus the means to read directories and stop it
class AsyncWalk extends Walk {
  readonly #signal?: AbortSignal;
  readonly #reader: DirectoryReader;

  constructor(matcher: FilePredicate, opts: WalkOptions) {
    super(matcher, opts);
    this.#signal = opts.signal;
    this.#reader = new DirectoryReader(this, opts.signal);
  }

  // The directory's children in name order. Asking starts the read, if it
  // wasn't already read ahead, and lets the reader read further ahead.
  read(dir: File, depth: number): Promise<File[]> {
    return this.#reader.read(dir, depth);
  }

  // Rejects as soon as the walk is aborted, rather than when the work is done,
  // which for a slow predicate could be a long wait
  abortable<T>(pending: Promise<T>): Promise<T> {
    const signal = this.#signal;
    if (!signal) {
      return pending;
    }
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = (): void => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
      pending.then((value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      }, (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      });
    });
  }

  // For after a yield, as whoever reads the walk may have aborted it meanwhile
  throwIfAborted(): void {
    this.#signal?.throwIfAborted();
  }
}

// A linked directory that resolves to one of its own ancestors would be walked forever
async function isCyclicLink(link: File): Promise<boolean> {
  const target = await fsp.realpath(link.getName());
  for (const ancestor of ancestorsOf(link)) {
    if (await fsp.realpath(ancestor) === target) {
      return true;
    }
  }
  return false;
}

// Broken links are skipped, as are all links when ignoreSymlinks is set
async function isVisitableLink(link: File, walk: AsyncWalk): Promise<boolean> {
  if (walk.ignoreSymlinks) {
    return false;
  }
  try {
    return !(await link.isDirectory() && await isCyclicLink(link));
  } catch {
    return false;
  }
}

// An entry's match, if any, and for a directory to walk, its children,
// already being read.
type Visit = {match?: File; children?: Promise<File[]>};

const NOTHING: Visit = Object.freeze({});

// A promise per entry is the main cost of an async walk, so one is only made
// when needed: for a link to stat, or a matcher that needs I/O.
// Anything else, such as a file typed by readdir and matched by extension, is
// visited synchronously.
type Visited = Visit | Promise<Visit>;

// Links have no known kind, so need a stat
async function visitUntyped(file: File, walk: AsyncWalk, depth: number): Promise<Visit> {
  return visitTyped(file, typeOf(await file.getStats()), walk, depth);
}

async function visitLink(link: File, walk: AsyncWalk, depth: number): Promise<Visit> {
  return await isVisitableLink(link, walk) ? visitUntyped(link, walk, depth) : NOTHING;
}

function visitTyped(file: File, type: EntryType, walk: AsyncWalk, depth: number): Visited {
  if (type === EntryType.DIRECTORY && walk.shouldSkipDirectory(file)) {
    return NOTHING;
  }
  // The read starts when the directory is visited, which may be ahead of the
  // walk reaching it. That is how linked directories are read ahead, as the
  // reader can't know them until they've been stat'ed.
  const children = type === EntryType.DIRECTORY && walk.canDescend(depth) ? walk.read(file, depth) : undefined;
  if (!walk.isCandidate(file, type)) {
    return children ? {children} : NOTHING;
  }
  if (walk.isSyncMatcher) {
    return walk.matcher.testSync(file) ? {match: file, children} : children ? {children} : NOTHING;
  }
  return walk.matcher.test(file).then(isMatch => ({match: isMatch ? file : undefined, children}));
}

// Children always have a dirent, so only links lack a known kind
function visitChild(child: File, walk: AsyncWalk, depth: number): Visited {
  const kind = getKnownKind(child);
  const visited = kind ? visitTyped(child, typeOf(kind), walk, depth) : visitLink(child, walk, depth);
  return visited instanceof Promise ? prefetch(visited) : visited;
}

// Matches are yielded in batches, in walk order: an entry, then everything
// below it, then its next sibling, with siblings in name order. A batch is
// yielded before walking down, so matches arrive as they are found.
async function* walkChildren(children: File[], walk: AsyncWalk, depth: number): AsyncGenerator<File[]> {
  let matches: File[] = [];

  const ahead = new StartAhead(children, WINDOW, (child: File) => visitChild(child, walk, depth));

  for (let next = 0; next < children.length; next++) {
    const visited = ahead.take(next);
    const visit = visited instanceof Promise ? await walk.abortable(visited) : visited;

    if (visit.match) {
      matches.push(visit.match);
    }
    if (visit.children) {
      if (matches.length > 0) {
        yield matches;
        walk.throwIfAborted();
        matches = [];
      }
      yield* walkChildren(await walk.abortable(visit.children), walk, depth + 1);
    }
  }
  if (matches.length > 0) {
    yield matches;
    walk.throwIfAborted();
  }
}

export async function* walkAsync(
  dir: string,
  matcher: FilePredicate,
  opts: WalkOptions
): AsyncGenerator<File[]> {
  opts.signal?.throwIfAborted();
  const root = new File(dir);
  let stats;
  try {
    stats = await root.getStats();
  } catch (error) {
    throw createPathError(dir, error);
  }
  assertDirectory(dir, stats);

  // The root is never a match, only the place to search, so the walk starts at its children
  const walk = new AsyncWalk(matcher, opts);
  yield* walkChildren(await walk.abortable(walk.read(root, 0)), walk, 1);
}
