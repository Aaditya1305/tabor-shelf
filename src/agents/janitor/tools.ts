// Which shelf tools the janitor's model may call, per mode. Built-in tools (Bash, Read, Write, Web...) are never
// offered (the query passes tools: []); only these MCP tools are allowed, and a dry run leaves the write tool out, so
// the model can plan but has no way to change the shelf.
export const SERVER_NAME = "shelf";
export type Mode = "propose" | "file";

export const mcpName = (tool: string) => `mcp__${SERVER_NAME}__${tool}`;

export const READ_TOOLS = [
  "shelf_recent",
  "shelf_search",
  "shelf_get",
  "shelf_boards",
  "shelf_board_items",
  "shelf_proposals",
  "shelf_vocabulary",
] as const;

export const WRITE_TOOL: Record<Mode, string> = {
  propose: "shelf_board_propose",
  file: "shelf_board_file",
};

/** Every other shelf tool a key might list: denied by name as well, in case the key ever holds more scopes. */
export const NEVER_TOOLS = [
  "shelf_board_unfile",
  "shelf_proposal_decide",
  "shelf_board_access",
  "shelf_save",
  "shelf_save_many",
  "shelf_tag",
  "shelf_review",
  "shelf_set_visibility",
  "shelf_keys",
  "shelf_cite",
  "shelf_context",
] as const;

export function allowedTools(mode: Mode, dryRun: boolean): string[] {
  return [...READ_TOOLS, ...(dryRun ? [] : [WRITE_TOOL[mode]])].map(mcpName);
}

export function disallowedTools(mode: Mode, dryRun: boolean): string[] {
  const writes = Object.values(WRITE_TOOL).filter((t) => dryRun || t !== WRITE_TOOL[mode]);
  return [...writes, ...NEVER_TOOLS].map(mcpName);
}
