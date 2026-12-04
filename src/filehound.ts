import * as path from 'node:path';

import { EventEmitter } from 'node:events';
import type { Stats } from 'node:fs';
import { from } from './arrays.js';
import { reducePaths } from './files.js';
import {type FilePredicate, matchAll} from './matchers.js';
import type { File } from './file.js';
import {FileType} from './filetype.js';
import {walkAsync} from './walker/async.js';
import {walkSync} from './walker/sync.js';
import type {WalkOptions} from './walker/walk.js';

const fileTypes: readonly string[] = Object.values(FileType);

/**
 * Options for {@link FileHound.find} and {@link FileHound.iterate}.
 */
export type SearchOptions = {
  /**
   * Stops the search when aborted. The search then rejects with the
   * signal's reason, which is an `AbortError` unless another is given.
   */
  signal?: AbortSignal;
};

/**
 * A match returned when {@link FileHound.includeFileStats} is set.
 */
export type FileWithStats = {
  /** the path of the matching file */
  path: string;
  /** the file's stats, as returned by `fs.stat` */
  stats: Stats;
};

/**
 * The payload of a `skip` event: a directory below a search path that
 * couldn't be read, so wasn't searched.
 */
export type SkipEvent = {
  /** the path of the directory, as it would be returned as a match */
  path: string;
  /** why it couldn't be read: an `EACCES`, `EPERM` or `ENOENT` error */
  error: NodeJS.ErrnoException;
};

/**
 * A fluent query for searching the file system.
 *
 * @typeParam T - the type of each match: a path, or a {@link FileWithStats}
 * when {@link FileHound.includeFileStats} is set
 *
 * @remarks
 * Configure a query by chaining methods, then run it with {@link FileHound.find}
 * or {@link FileHound.findSync}. Once a search has started the query is locked
 * and can no longer be modified.
 *
 * A directory below a search path that can't be read, such as one without
 * permission or one deleted during the search, is skipped, and the search
 * carries on. Each is reported with a `skip` event, whose payload is a
 * {@link SkipEvent}. A search path that can't be read fails the search.
 *
 * @example
 * ```ts
 * import { FileHound, ext } from 'filehound';
 *
 * const files = await FileHound.create()
 *   .paths('/tmp')
 *   .match(ext('json'))
 *   .depth(1)
 *   .find();
 * ```
 */
export class FileHound<T = string> extends EventEmitter {
  #searchPaths: string[];
  #maxDepth?: number;
  #types: FileType[];
  #matchExpression?: FilePredicate;
  #skipDirectories: string[] = [];
  #ignoreHiddenFiles = false;
  #ignoreHiddenDirectories = false;
  #ignoreSymlinks = false;
  #includeFileStats = false;
  #queryLocked = false;

  public constructor() {
    super();
    this.#searchPaths = [process.cwd()];
    this.#types = [FileType.REGULAR];
  }

  /**
   * Static factory method to create an instance of FileHound
   *
   * @returns a new FileHound instance
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const filehound = FileHound.create();
   * ```
   */
  public static create(): FileHound {
    return new FileHound();
  }

  /**
   * Executes one or more FileHound queries and combines their results
   *
   * @param args - the FileHound instances to execute
   * @returns a Promise of all matches. If the Promise fulfils,
   * the fulfilment value is an array of all files matched by any of the queries
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.any(fh1, fh2);
   * ```
   */
  public static async any<T>(...args: FileHound<T>[]): Promise<T[]> {
    const pending = args.map(fh => fh.find());
    const files = await Promise.all(pending);

    return files.flat();
  }
  /**
   * Defines the search paths: the directories to search. Duplicate paths are
   * removed and each path is normalised. Defaults to the current working directory.
   *
   * @param paths - one or more directory paths
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started. A path that
   * doesn't exist, or isn't a directory, is rejected when the search runs.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .paths('/tmp', '/etc') // or ['/tmp', '/etc']
   *   .find();
   * ```
   */
  public paths(...paths: string[]): this;
  /**
   * Defines the search paths from an array.
   *
   * @param paths - an array of paths
   * @returns the FileHound instance
   */
  public paths(paths: string[]): this;
  public paths(...args: (string | string[])[]): this {
    this.#throwIfQueryLocked();
    this.#searchPaths = [...new Set(from(args))].map(path.normalize);
    return this;
  }

  /**
   * Specifies the criteria that files must satisfy to be included in the
   * results. Defaults to matching all files.
   *
   * @param query - the predicate used to test each file
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @throws `TypeError`
   * Thrown if the query is not a valid matcher.
   * @example
   * ```ts
   * import { FileHound, ext } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .match(ext('json'))
   *   .find();
   * ```
   */
  public match(query: FilePredicate): this {
    this.#throwIfQueryLocked();

    if (query === null || query === undefined || typeof query !== 'object' || typeof query.test !== 'function' || typeof query.testSync !== 'function') {
      throw new TypeError('Match expression must be a valid matcher');
    }

    this.#matchExpression = query;
    return this;
  }

  /**
   * Skips directories by name: a directory whose name matches any of the
   * given names is neither searched nor returned. Use it to keep the search
   * out of directories such as `node_modules`, which a {@link FileHound.match}
   * predicate can only exclude from the results after searching them.
   * Calling it again replaces the names.
   *
   * @remarks
   * Each name is matched against a directory's name only, not its path,
   * following Node's [`path.matchesGlob`](https://nodejs.org/api/path.html#pathmatchesglobpath-pattern).
   * A plain name, such as `'node_modules'`, matches exactly, and a glob, such
   * as `'build-*'`, matches any name it describes. Every directory below the
   * search paths is tested, including linked directories, but not the search
   * paths themselves.
   *
   * @param names - one or more directory names or globs
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @throws `RangeError`
   * Thrown if no names are given.
   * @throws `TypeError`
   * Thrown if a name is not a non-empty string, or contains a path separator.
   * @example
   * ```ts
   * import { FileHound, ext } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .skipDirectories('node_modules', '.git', 'build-*')
   *   .match(ext('js'))
   *   .find();
   * ```
   */
  public skipDirectories(...names: string[]): this {
    this.#throwIfQueryLocked();
    this.#validateDirectoryNames(names);

    this.#skipDirectories = names;
    return this;
  }

  /**
   * Specify the directory search depth. If set to zero, recursive searching
   * will be disabled. Directories at the limit are not searched, but are
   * still returned when {@link FileHound.type} includes directories.
   *
   * @param depth - the maximum search depth (a non-negative integer)
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @throws `RangeError`
   * Thrown if depth is negative or not an integer.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .depth(0)
   *   .find(); // array of file names only in the current directory
   * ```
   */
  public depth(depth: number): this {
    this.#throwIfQueryLocked();

    if (depth < 0 || !Number.isSafeInteger(depth)) {
      throw new RangeError('Depth must be a non-negative integer');
    }

    this.#maxDepth = depth;

    return this;
  }

  /**
   * Specifies the types of file system entry to return. Defaults to
   * regular files only.
   *
   * @param types - one or more file types
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @throws `RangeError`
   * Thrown if no file types are given.
   * @throws `TypeError`
   * Thrown if an invalid file type is given.
   * @example
   * ```ts
   * import { FileHound, FileType } from 'filehound';
   *
   * const directories = await FileHound.create()
   *   .type(FileType.DIRECTORY)
   *   .find();
   * ```
   */
  public type(...types: FileType[]): this {
    this.#throwIfQueryLocked();
    this.#validateTypeArguments(types);

    this.#types = types;
    return this;
  }

  /**
   * Excludes hidden files (names beginning with a dot) from the results
   *
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .ignoreHiddenFiles()
   *   .find();
   * ```
   */
  public ignoreHiddenFiles(): this {
    this.#throwIfQueryLocked();
    this.#ignoreHiddenFiles = true;
    return this;
  }

  /**
   * Excludes hidden directories (names beginning with a dot), and their
   * contents, from the search
   *
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .ignoreHiddenDirectories()
   *   .find();
   * ```
   */
  public ignoreHiddenDirectories(): this {
    this.#throwIfQueryLocked();
    this.#ignoreHiddenDirectories = true;
    return this;
  }

  /**
   * Excludes symbolic links from the search. Linked files are not matched
   * and linked directories are not searched.
   *
   * @remarks
   * By default, symbolic links are followed: a linked file is matched as its
   * target and a linked directory is searched. Broken links, and links back to
   * a directory already being searched, are always skipped.
   *
   * @returns the FileHound instance
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .ignoreSymlinks()
   *   .find();
   * ```
   */
  public ignoreSymlinks(): this {
    this.#throwIfQueryLocked();
    this.#ignoreSymlinks = true;
    return this;
  }

  /**
   * Returns each match with its stats, as `{ path, stats }`, in place of
   * its path. Stats already fetched by a predicate are reused.
   *
   * @returns the FileHound instance, typed to return {@link FileWithStats} matches
   * @throws `Error`
   * Thrown if the query is locked because a search has started.
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const files = await FileHound.create()
   *   .includeFileStats()
   *   .find();
   *
   * files.forEach(({ path, stats }) => console.log(path, stats.size));
   * ```
   */
  public includeFileStats(): FileHound<FileWithStats> {
    this.#throwIfQueryLocked();
    this.#includeFileStats = true;
    return this as FileHound<unknown> as FileHound<FileWithStats>;
  }

  /**
   * Asynchronously executes a file search. Once called, the query is
   * locked and can no longer be modified.
   *
   * @param options - a signal to stop the search
   * @returns a Promise of all matches. If the Promise fulfils,
   * the fulfilment value is an array of all matching files
   *
   * @remarks
   * Emits a `match` event for each matching file, a `skip` event for each
   * directory that couldn't be read, an `error` event if the search fails or
   * is aborted and an `end` event when the search completes.
   *
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const filehound = FileHound.create();
   * const files = await filehound.find();
   *
   * console.log(files);
   * ```
   * @example
   * Giving up on a search after five seconds:
   * ```ts
   * const files = await FileHound.create()
   *   .paths('/')
   *   .find({ signal: AbortSignal.timeout(5000) });
   * ```
   */
  public async find(options: SearchOptions = {}): Promise<T[]> {
    this.#queryLocked = true;

    const found: T[] = [];
    try {
      for await (const results of this.#getNextBatch(options.signal)) {
        for (const result of results) {
          found.push(result);
          this.emit('match', result);
          options.signal?.throwIfAborted();
        }
      }
      return found;
    } catch (error) {
      this.emit('error', error);
      throw error;
    } finally {
      this.emit('end');
    }
  }

  /**
   * Asynchronously executes a file search, returning matches one at a time
   * as they are found, in the same order as {@link FileHound.find}. Once
   * called, the query is locked and can no longer be modified.
   *
   * @remarks
   * The search runs ahead of the loop by a bounded amount, so a large search
   * can be read without holding every match in memory. Breaking out of the
   * loop stops the search.
   *
   * Emits a `match` event as each match is returned, a `skip` event for each
   * directory that couldn't be read, an `error` event if the search fails or
   * is aborted and an `end` event when the search finishes: when every match
   * has been returned, the search fails or is aborted, or the loop is left
   * early.
   *
   * @param options - a signal to stop the search
   * @returns an async iterator of matches
   * @example
   * ```ts
   * import { FileHound, ext } from 'filehound';
   *
   * const query = FileHound.create()
   *   .paths('/tmp')
   *   .match(ext('json'));
   *
   * for await (const file of query.iterate()) {
   *   console.log(file);
   * }
   * ```
   */
  public iterate(options: SearchOptions = {}): AsyncGenerator<T> {
    this.#queryLocked = true;
    return this.#iterate(options.signal);
  }

  /**
   * Synchronously executes a file search. Once called, the query is
   * locked and can no longer be modified. Only `skip` events are emitted,
   * one for each directory that couldn't be read.
   *
   * @returns an array of all matching files
   * @example
   * ```ts
   * import { FileHound } from 'filehound';
   *
   * const filehound = FileHound.create();
   * const files = filehound.findSync();
   * console.log(files);
   * ```
   */
  public findSync(): T[] {
    this.#queryLocked = true;

    return this.getPaths()
      .flatMap(dir => this.#searchSync(dir))
      .map(file => this.#toResultSync(file));
  }

  /**
   * Returns the paths that will be searched. When no depth is set, any path
   * that is a subdirectory of another search path is removed, as it would
   * otherwise be searched twice.
   *
   * @returns a copy of the search paths
   */
  public getPaths(): string[] {
    const paths = this.#maxDepth !== undefined
      ? this.#searchPaths
      : reducePaths(this.#searchPaths);

    return [...paths];
  }

  #throwIfQueryLocked(): void {
    if (this.#queryLocked) {
      throw new Error('Cannot modify query after search has started');
    }
  }

  #validateDirectoryNames(names: string[]): void {
    if (names.length === 0) {
      throw new RangeError('At least one directory name must be specified');
    }

    names.forEach((name) => {
      if (typeof name !== 'string' || name.length === 0) {
        throw new TypeError(`Invalid directory name: ${String(name)}.`);
      }
      // Only a directory's name is matched, so a path could never match
      if (name.includes('/') || name.includes(path.sep)) {
        throw new TypeError(`Directory name must not contain a path separator: ${name}.`);
      }
    });
  }

  #validateTypeArguments(types: FileType[]): void {
    if (types.length === 0) {
      throw new RangeError('At least one file type must be specified');
    }

    types.forEach((type) => {
      if (!fileTypes.includes(type)) {
        throw new TypeError(`Invalid file type: ${type}.`);
      }
    });
  }

  #getMatchExpression(): FilePredicate {
    return this.#matchExpression ?? matchAll();
  }

  async #toResult(file: File): Promise<T> {
    if (this.#includeFileStats) {
      return {path: file.getName(), stats: await file.getStats()} as T;
    }
    return file.getName() as T;
  }

  #toResultSync(file: File): T {
    if (this.#includeFileStats) {
      return {path: file.getName(), stats: file.getStatsSync()} as T;
    }
    return file.getName() as T;
  }

  #searchSync(dir: string): File[] {
    return walkSync(dir, this.#getMatchExpression(), this.#getOptions());
  }

  async *#iterate(signal?: AbortSignal): AsyncGenerator<T> {
    try {
      for await (const results of this.#getNextBatch(signal)) {
        for (const result of results) {
          this.emit('match', result);
          yield result;
          signal?.throwIfAborted();
        }
      }
    } catch (error) {
      this.emit('error', error);
      throw error;
    } finally {
      this.emit('end');
    }
  }

  async *#getNextBatch(signal?: AbortSignal): AsyncGenerator<T[]> {
    for (const dir of this.getPaths()) {
      for await (const files of walkAsync(dir, this.#getMatchExpression(), this.#getOptions(signal))) {
        yield this.#includeFileStats
          ? await Promise.all(files.map(file => this.#toResult(file)))
          : files.map(file => file.getName() as T);
      }
    }
  }
  #getOptions(signal?: AbortSignal): WalkOptions {
    return {
      ignoreHiddenDirectories: this.#ignoreHiddenDirectories,
      ignoreHiddenFiles: this.#ignoreHiddenFiles,
      ignoreSymlinks: this.#ignoreSymlinks,
      maxDepth: this.#maxDepth,
      fileTypes: this.#types,
      skipDirectories: this.#skipDirectories,
      signal,
      onSkip: (dir, error) => this.emit('skip', {path: dir, error} satisfies SkipEvent)
    };
  }
}
