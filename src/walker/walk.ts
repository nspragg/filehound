import {basename, dirname, matchesGlob, resolve} from 'node:path';
import type {File, FileKind} from '../file.js';
import {FileType} from '../filetype.js';
import {type FilePredicate, isSyncPredicate} from '../matchers.js';

export type WalkOptions = {
    maxDepth?: number;
    ignoreHiddenFiles: boolean;
    ignoreHiddenDirectories: boolean;
    ignoreSymlinks: boolean;
    fileTypes: FileType[];
    // Globs matched against directory names. Those matched are neither returned nor walked.
    skipDirectories: readonly string[];
    // Only the async walk can be stopped
    signal?: AbortSignal;
    // Called, in walk order, for each directory below the search path that
    // couldn't be read and so wasn't walked
    onSkip?: (dir: string, error: NodeJS.ErrnoException) => void;
};

// Directories below the search path that can't be read, or that went away
// during the walk, are skipped like find(1) does, rather than failing the
// whole search. The search path itself is never skipped.
const SKIPPABLE = new Set(['EACCES', 'EPERM', 'ENOENT']);

export function isSkippable(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && SKIPPABLE.has((error as NodeJS.ErrnoException).code ?? '');
}

// Every entry has one. FileType is the public subset; anything else, such as a
// socket or FIFO, is OTHER and never matched.
export const EntryType = {...FileType, OTHER: 'other'} as const;

export type EntryType = typeof EntryType[keyof typeof EntryType];

export function createPathError(name: string, cause: unknown): Error {
  return new Error(`'${name}' is not a valid path`, {cause});
}

// Search paths are where to search, so must be directories
export function assertDirectory(name: string, stats: FileKind): void {
  if (!stats.isDirectory()) {
    throw new Error(`'${name}' is not a directory`);
  }
}

// State shared by a walk. The async and sync walks (async.ts and sync.ts) share
// everything except the calls that touch the file system, and both return
// matches in name order.
export class Walk {
  readonly matcher: FilePredicate;
  // Checked once, as combined predicates work it out from their parts
  readonly isSyncMatcher: boolean;
  readonly #opts: WalkOptions;

  constructor(matcher: FilePredicate, opts: WalkOptions) {
    this.matcher = matcher;
    this.isSyncMatcher = isSyncPredicate(matcher);
    this.#opts = opts;
  }

  get ignoreSymlinks(): boolean {
    return this.#opts.ignoreSymlinks;
  }

  // Rethrows anything but an unreadable directory
  skip(dir: File, error: unknown): void {
    if (!isSkippable(error)) {
      throw error;
    }
    this.#opts.onSkip?.(dir.getName(), error);
  }

  isCandidate(file: File, type: EntryType): boolean {
    switch (type) {
      case EntryType.DIRECTORY:
        return this.#typeEnabled(type);
      case EntryType.REGULAR:
        return this.#typeEnabled(type) && !(this.#opts.ignoreHiddenFiles && file.isHiddenSync());
      case EntryType.OTHER:
        return false;
    }
  }

  // Hidden directories, when ignored, and those named by skipDirectories are
  // neither returned nor walked. Only names are tested, so the async walk
  // can skip a directory before reading it ahead.
  shouldSkipDirectory(dir: File): boolean {
    return (this.#opts.ignoreHiddenDirectories && dir.isHiddenSync()) || this.#isSkippedName(dir);
  }

  // depth counts levels below the root, which is 0. A directory beyond
  // maxDepth is still returned, like any other entry at its level, but not walked.
  canDescend(depth: number): boolean {
    return this.#opts.maxDepth === undefined || depth <= this.#opts.maxDepth;
  }

  #isSkippedName(dir: File): boolean {
    const skip = this.#opts.skipDirectories;
    if (skip.length === 0) {
      return false;
    }
    const name = basename(dir.getName());
    return skip.some(pattern => matchesGlob(name, pattern));
  }

  #typeEnabled(type: FileType): boolean {
    return this.#opts.fileTypes.includes(type);
  }
}

export function typeOf(kind: FileKind): EntryType {
  return kind.isDirectory() ? EntryType.DIRECTORY : kind.isFile() ? EntryType.REGULAR : EntryType.OTHER;
}

export function byName(a: File, b: File): number {
  return a.getName() < b.getName() ? -1 : a.getName() > b.getName() ? 1 : 0;
}

export function ancestorsOf(file: File): string[] {
  const ancestors = [];
  let ancestor = dirname(resolve(file.getName()));
  while (dirname(ancestor) !== ancestor) {
    ancestors.push(ancestor);
    ancestor = dirname(ancestor);
  }
  ancestors.push(ancestor);

  return ancestors;
}
