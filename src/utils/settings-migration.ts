/**
 * Moving the server's own files into the data folder when deprecated folder settings are replaced (`setup doctor
 * --migrate`). Only files this server writes are moved, matched by name, never a whole folder: a report folder or a
 * feedback folder can be one the user shares with other files. Nothing is ever overwritten.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { projectFolderName } from './remediation.js';

export type FileKind = 'maps' | 'feedback' | 'frameworks' | 'reports';

/** Files this server writes, by kind. */
export const OWN_FILE: Record<FileKind, RegExp> = {
  maps: /^(map|explore)-[\w-]+\.json$/i,
  feedback: /^\d{14}-[0-9a-f]{4}(\.part\d+)?(\.events\.jsonl|\.md)$/i,
  frameworks: /^test-frameworks\.json$/i,
  reports: /^[a-z0-9-]+-\d{8}-\d{4}(-\d+)?\.html$/i,
};

export interface Move { from: string; to: string; kind: FileKind }

/** A folder a deprecated setting (or the old default place) named, and the kind of file it holds. */
export interface Source { kind: FileKind; folder: string; /** feedback only: files sit in project subfolders (the old default place). */ projectFolders?: boolean }

const files = (folder: string, re: RegExp): string[] => {
  try {
    return readdirSync(folder).filter((n) => re.test(n) && statSync(join(folder, n)).isFile());
  } catch {
    return [];
  }
};

const subfolders = (folder: string): string[] => {
  try {
    return readdirSync(folder).filter((n) => statSync(join(folder, n)).isDirectory());
  } catch {
    return [];
  }
};

/** Feedback notes kept directly in one folder: the project they describe is that folder's project. */
export function feedbackProjectOf(folder: string): string {
  const base = /^(remediation|mcp-feedback|feedback)$/i.test(basename(folder)) ? dirname(folder) : folder;
  return projectFolderName(base);
}

/** Where each of the server's files in these folders goes inside the data folder. Same place in and out = no move. */
export function planMoves(sources: Source[], dataFolder: string): Move[] {
  const out: Move[] = [];
  const seen = new Set<string>();
  const add = (from: string, to: string, kind: FileKind) => {
    if (resolve(from) === resolve(to) || seen.has(resolve(from))) return;
    seen.add(resolve(from));
    out.push({ from, to, kind });
  };
  for (const s of sources) {
    const re = OWN_FILE[s.kind];
    if (s.kind === 'feedback' && s.projectFolders) {
      for (const p of subfolders(s.folder)) for (const f of files(join(s.folder, p), re)) add(join(s.folder, p, f), join(dataFolder, 'feedback', p, f), 'feedback');
      continue;
    }
    for (const f of files(s.folder, re)) {
      const to = s.kind === 'maps' ? join(dataFolder, 'maps', f)
        : s.kind === 'reports' ? join(dataFolder, 'reports', f)
          : s.kind === 'frameworks' ? join(dataFolder, f)
            : join(dataFolder, 'feedback', feedbackProjectOf(s.folder), f);
      add(join(s.folder, f), to, s.kind);
    }
  }
  return out;
}

export interface MoveResult { moved: Move[]; kept: Array<Move & { reason: string }> }

/** Moves each file; a file already at the target is left where it was (never overwritten). */
export function applyMoves(moves: Move[]): MoveResult {
  const result: MoveResult = { moved: [], kept: [] };
  for (const m of moves) {
    if (existsSync(m.to)) { result.kept.push({ ...m, reason: 'a file with that name is already there' }); continue; }
    try {
      mkdirSync(dirname(m.to), { recursive: true });
      try {
        renameSync(m.from, m.to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        copyFileSync(m.from, m.to); // another drive: copy, then remove the original
        unlinkSync(m.from);
      }
      result.moved.push(m);
    } catch (e) {
      result.kept.push({ ...m, reason: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
    }
  }
  return result;
}
