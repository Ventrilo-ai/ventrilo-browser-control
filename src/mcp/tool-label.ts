import type { ToolAnnotations } from '@modelcontextprotocol/server';

/**
 * A tool's display title and hints. The title is also repeated as
 * `annotations.title`, which some host directories read instead of the
 * top-level `title`.
 */
export function titled(
  title: string,
  annotations: Omit<ToolAnnotations, 'title'>,
): { title: string; annotations: ToolAnnotations } {
  return { title, annotations: { title, ...annotations } };
}
