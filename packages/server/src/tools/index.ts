import { actionTools } from './actionTools';
import { codeTools } from './codeTools';
import { fsTools } from './fsTools';
import { ToolRegistry } from './registry';
import { searchGitTools } from './searchGitTools';

export { ToolRegistry, type ToolContext, type ToolResult } from './registry';

/** Every tool MindXYZ offers, in the order clients list them. */
export const createToolRegistry = () =>
  new ToolRegistry([...fsTools, ...searchGitTools, ...codeTools, ...actionTools]);
