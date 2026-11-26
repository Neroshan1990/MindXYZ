import type { FsEntry } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { openFile, openHeadDiff, removePath, renamePath } from '../editor/session';
import { useGit } from '../git';
import {
  baseName,
  errorMessage,
  getState,
  joinPath,
  notify,
  parentOf,
  setState,
  type MenuItem,
} from '../store';
import { newTerminal } from '../terminal/terminals';
import { confirmDialog, promptDialog, validateFileName } from '../ui/dialogs';
import { expandDir, loadDir } from './tree';

export async function newEntry(parentDir: string, type: 'file' | 'dir') {
  const name = await promptDialog({
    title: type === 'file' ? 'New file' : 'New folder',
    label: parentDir ? `In ${parentDir}/` : 'In the workspace root',
    okLabel: 'Create',
    validate: validateFileName,
  });
  if (!name) return;
  const path = joinPath(parentDir, name);
  try {
    await api.create({ path, type });
    expandDir(parentDir);
    await loadDir(parentDir);
    if (type === 'file') void openFile(path);
  } catch (err) {
    notify(`Could not create ${name}: ${errorMessage(err)}`, 'error');
  }
}

export async function renameEntry(entry: FsEntry) {
  const dot = entry.name.lastIndexOf('.');
  const name = await promptDialog({
    title: `Rename ${entry.type === 'dir' ? 'folder' : 'file'}`,
    initial: entry.name,
    selection: [0, entry.type === 'file' && dot > 0 ? dot : entry.name.length],
    okLabel: 'Rename',
    validate: validateFileName,
  });
  if (!name || name === entry.name) return;
  const to = joinPath(parentOf(entry.path), name);
  try {
    await api.rename({ from: entry.path, to });
    renamePath(entry.path, to);
    await loadDir(parentOf(entry.path));
  } catch (err) {
    notify(`Could not rename: ${errorMessage(err)}`, 'error');
  }
}

export async function deleteEntry(entry: FsEntry) {
  const ok = await confirmDialog({
    title: `Delete ${entry.type === 'dir' ? 'folder' : 'file'}?`,
    message:
      entry.type === 'dir'
        ? `"${entry.path}" and everything inside it will be permanently deleted.`
        : `"${entry.path}" will be permanently deleted.`,
    okLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.remove(entry.path);
    removePath(entry.path);
    await loadDir(parentOf(entry.path));
  } catch (err) {
    notify(`Could not delete: ${errorMessage(err)}`, 'error');
  }
}

export async function copyPath(rel: string) {
  const root = getState().me?.workspaceRoot ?? '';
  const abs = rel ? `${root.replace(/\/$/, '')}/${rel}` : root;
  try {
    await navigator.clipboard.writeText(abs);
    notify('Path copied');
  } catch {
    // Clipboard API needs a secure context; fall back to showing it.
    await promptDialog({ title: 'Path', initial: abs, okLabel: 'Close' });
  }
}

export function openTerminalIn(dir: string) {
  newTerminal({ cwd: dir });
  if (matchMedia('(max-width: 767.98px)').matches) setState({ mobileView: 'terminal' });
}

/** Upload files into `dir`, asking before overwriting existing names. */
export async function uploadFiles(dir: string, files: File[]) {
  if (!files.length) return;
  const where = dir || 'the workspace root';
  try {
    notify(`Uploading ${files.length} file${files.length === 1 ? '' : 's'} to ${where}…`);
    const res = await api.upload(dir, files);
    let saved = res.saved.length;
    if (res.skipped.length) {
      const names = res.skipped.map(baseName);
      const ok = await confirmDialog({
        title: 'Replace existing files?',
        message: `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} already exist in ${where}.`,
        okLabel: 'Replace',
        danger: true,
      });
      if (ok) {
        const again = files.filter((f) => names.includes(f.name));
        saved += (await api.upload(dir, again, true)).saved.length;
      }
    }
    expandDir(dir);
    await loadDir(dir);
    if (saved) notify(`Uploaded ${saved} file${saved === 1 ? '' : 's'} to ${where}`);
  } catch (err) {
    notify(`Upload failed: ${errorMessage(err)}`, 'error');
  }
}

/** Open the browser's file picker and upload the chosen files into `dir`. */
export function pickAndUpload(dir: string) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = () => void uploadFiles(dir, [...(input.files ?? [])]);
  input.click();
}

/** Files download directly; folders arrive as .tar.gz. */
export function download(path: string) {
  const a = document.createElement('a');
  a.href = api.downloadUrl(path);
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

/** Open a changed file and show what changed since the last commit. */
export async function compareWithHead(path: string) {
  await openFile(path);
  await openHeadDiff(path);
}

/** Git states whose file has a committed version to compare with. */
const COMPARABLE = new Set(['M', 'R', 'C']);

export function entryMenuItems(entry: FsEntry): MenuItem[] {
  const isDir = entry.type === 'dir';
  const dirForNew = isDir ? entry.path : parentOf(entry.path);
  const changed = !isDir && COMPARABLE.has(useGit.getState().files[entry.path] ?? '');
  return [
    ...(!isDir ? [{ label: 'Open', action: () => void openFile(entry.path) }] : []),
    ...(changed
      ? [{ label: 'Compare with last commit', action: () => void compareWithHead(entry.path) }]
      : []),
    { label: 'New file…', action: () => void newEntry(dirForNew, 'file') },
    { label: 'New folder…', action: () => void newEntry(dirForNew, 'dir') },
    ...(isDir ? [{ label: 'Upload files…', action: () => pickAndUpload(entry.path) }] : []),
    { label: isDir ? 'Download as .tar.gz' : 'Download', action: () => download(entry.path) },
    { label: 'Rename…', action: () => void renameEntry(entry) },
    { label: 'Copy path', action: () => void copyPath(entry.path) },
    { label: 'Open in terminal', action: () => openTerminalIn(dirForNew) },
    ...(isDir ? [{ label: 'Refresh', action: () => void loadDir(entry.path) }] : []),
    { label: 'Delete…', action: () => void deleteEntry(entry), danger: true },
  ];
}
