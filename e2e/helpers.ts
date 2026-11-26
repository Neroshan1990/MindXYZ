import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { CONFLICT_FILE, PASSWORD, WORKSPACE } from './paths.mjs';

export { CONFLICT_FILE, PASSWORD };

/** Change a workspace file behind the IDE's back, as a terminal or another program would. */
export const writeWorkspace = (rel: string, text: string) =>
  writeFileSync(path.join(WORKSPACE, rel), text);
export const readWorkspace = (rel: string) => readFileSync(path.join(WORKSPACE, rel), 'utf8');

export async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('tree', { name: 'Files' })).toBeVisible();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** An explorer row by its file or folder name (its accessible name also has git badges). */
export const treeItem = (page: Page, name: string) =>
  page
    .getByRole('treeitem')
    .filter({ has: page.locator('.entry-name', { hasText: new RegExp(`^${escapeRe(name)}$`) }) });

/** Open a file from the explorer and wait for the editor to show it. */
export async function openFromExplorer(page: Page, name: string) {
  await treeItem(page, name).click();
  await expect(page.locator('.editor-pane .crumbs')).toHaveText(new RegExp(`${name}$`));
  await expect(page.locator('.cm-host .cm-content')).toBeVisible();
}

/** What the visible terminal shows (xterm's DOM renderer). */
export const terminalText = (page: Page) => page.locator('.term-host .xterm-rows');
