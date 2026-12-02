import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export const projectReadTool = { type: 'function', name: 'orquesta_project_read',
  description: 'Read any relevant file or list a directory inside the selected project, including other agents\' context. This is not restricted to the initial context list. Use a relative path, starting with "." to explore. Results are paged; pass nextOffset to continue. It cannot execute commands or write files.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['path', 'offset'],
    properties: { path: { type: 'string', minLength: 1, maxLength: 4096 }, offset: { type: 'integer', minimum: 0 } } } };

export async function readAssistantProject(rootPath: string, args: unknown) {
  const input = args as { path: string; offset: number };
  if (!input || typeof input.path !== 'string' || input.path.length > 4096 || input.path.includes('\0')
    || !Number.isSafeInteger(input.offset) || input.offset < 0 || Object.keys(input).some(key => !['path', 'offset'].includes(key))) throw new Error('project_read_invalid');
  const root = await realpath(rootPath);
  const target = await realpath(path.resolve(root, input.path));
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('project_read_outside_selected_project');
  const metadata = await stat(target);
  if (metadata.isDirectory()) {
    const entries = (await readdir(target, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    return { path: input.path, kind: 'directory', entries: entries.slice(input.offset, input.offset + 200).map(item => ({ name: item.name, kind: item.isDirectory() ? 'directory' : item.isFile() ? 'file' : 'link' })),
      nextOffset: input.offset + 200 < entries.length ? input.offset + 200 : null };
  }
  if (!metadata.isFile() || metadata.size > 8 * 1024 * 1024) throw new Error('project_read_not_bounded_text');
  const bytes = await readFile(target);
  if (bytes.byteLength > 8 * 1024 * 1024) throw new Error('project_read_not_bounded_text');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('project_read_binary');
  return { path: input.path, kind: 'file', text: text.slice(input.offset, input.offset + 16000),
    nextOffset: input.offset + 16000 < text.length ? input.offset + 16000 : null };
}
