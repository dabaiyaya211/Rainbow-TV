declare module '@deepseek-ai/dsh-mcp-client' {
  export interface StdioConfig {
    transport: 'stdio';
    serverName: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
    toolCallTimeoutMs: number;
    failOnStartupError: boolean;
  }

  export function apply(ctx: unknown, config: StdioConfig): Promise<void>;
}

declare module '@deepseek-ai/dsh-tools' {
  export function defineTool<T = unknown>(definition: Record<string, unknown>): T;
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right' {
  export interface SidebarRightTabNavigation {
    params?: {
      projectId?: string;
      canvasId?: string;
      templateId?: string;
      page?: string;
      clone?: boolean;
    };
  }

  export interface SidebarRightTabSnapshot {
    id?: string;
    kind?: string;
    visible?: boolean;
    navigation?: SidebarRightTabNavigation;
  }

  export function useTabInfo(): { tab?: SidebarRightTabSnapshot } | undefined;
}

declare module '*.css' {
  const cssText: string;
  export default cssText;
}

declare module '*.jpg' {
  const dataUrl: string;
  export default dataUrl;
}

declare module '*.webp' {
  const dataUrl: string;
  export default dataUrl;
}

declare module '*.png' {
  const dataUrl: string;
  export default dataUrl;
}
