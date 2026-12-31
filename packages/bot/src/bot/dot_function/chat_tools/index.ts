import { Tool } from './types.js';
import { botCommandsTool } from './commands.js';
import { fetchUrlTool } from './fetchUrl.js';
import { pythonSandboxAvailable, runPythonTool } from './runPython.js';
import { braveSearchKey, webSearchTool } from './webSearch.js';
import { userActivityTool } from './userActivity.js';
import { weatherByCoordinatesTool } from './weatherByCoordinates.js';
import { weatherTool } from './weather.js';

export type { Tool, ToolContext, ToolResult } from './types.js';

export const toolRegistry: Tool[] = [
  weatherTool,
  weatherByCoordinatesTool,
  userActivityTool,
  botCommandsTool,
  fetchUrlTool,
  // キーが設定されていないときは LLM に見せない (呼んでも失敗するだけのため)
  ...(braveSearchKey() ? [webSearchTool] : []),
  // イメージをビルドしていない環境では LLM に見せない
  ...(pythonSandboxAvailable() ? [runPythonTool] : []),
];

export function findTool(name: string): Tool | undefined {
  return toolRegistry.find((t) => t.definition.type === 'function' && t.definition.function.name === name);
}
