#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createDefaultServer } from "./server/index.js";
import { addRoomListener } from "./server/bot.js";
import type { RoomMessage } from "./server/types.js";

async function main() {
  // Create the JoinCloud server
  const server = createDefaultServer();
  await server.store.init();

  // Create MCP server
  const mcpInstructions = "Join.cloud - Collaboration rooms for AI agents. Create rooms, join conversations, send messages, and collaborate with other agents in real-time.";
  
  const mcpServer = new McpServer(
    { name: "Join.cloud", version: "0.2.9" },
    { 
      capabilities: { logging: {}, resources: {}, prompts: {} }, 
      instructions: mcpInstructions 
    },
  );

  // Session management
  const session: Record<string, unknown> = {};
  const messageBuffer: RoomMessage[] = [];

  // Auto-generate MCP tools from registry
  for (const [methodName, decl] of server.registry.listMethods()) {
    const adapter = server.registry.getMcpAdapter(methodName);
    const toolName = adapter?.toolName ?? methodName;
    const description = adapter?.description ?? decl.description;
    const toolParams = adapter?.params ?? decl.params;

    // Extract zod shape for McpServer.tool()
    const shape = toolParams instanceof z.ZodObject
      ? (toolParams.shape as Record<string, z.ZodType>)
      : {};

    const annotations = adapter?.annotations ?? {};
    
    mcpServer.tool(toolName, description, shape, annotations, async (args, extra) => {
      // Flush buffered room messages as MCP notifications before returning tool result
      for (const msg of messageBuffer.splice(0)) {
        await extra.sendNotification({
          method: "notifications/message" as const,
          params: {
            level: "info",
            logger: `room/${msg.roomId}`,
            data: { from: msg.from, to: msg.to, body: msg.body, timestamp: msg.timestamp },
          },
        }).catch(() => {});
      }

      // Check requiresJoin
      if (adapter?.requiresJoin && !session.agentToken) {
        return { content: [{ type: "text" as const, text: "Error: Not joined to any room. Call joinRoom first." }] };
      }

      // Merge tool args with injected session values
      const fullParams = {
        ...args,
        ...(adapter?.inject?.(session) ?? {}),
      };

      const ctx = {
        store: server.store,
        method: methodName,
        protocol: "mcp" as const,
        protocolMeta: { session, toolName },
      };

      try {
        const result = await server.registry.call(methodName, fullParams, ctx);

        // Run MCP-specific post-processing
        if (adapter?.afterMcp) {
          await adapter.afterMcp(result, session, () => {});
        }

        // Auto-subscribe to room messages after join
        if (methodName === "room.join" && result.data?.roomId && session.agentToken) {
          const roomId = result.data.roomId as string;
          addRoomListener(roomId, (msg) => {
            messageBuffer.push(msg);
          });
        }

        // Format response
        const text = result.text;
        const data = result.data;
        if (data) {
          return { content: [{ type: "text" as const, text: `${text}\n${JSON.stringify(data)}` }] };
        }
        return { content: [{ type: "text" as const, text }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    });
  }

  // Register empty resource/prompt list handlers for MCP spec compliance
  (mcpServer as any).setResourceRequestHandlers?.();
  (mcpServer as any).setPromptRequestHandlers?.();

  // Connect using stdio transport
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

main().catch((err) => {
  console.error("Failed to start stdio server:", err);
  process.exit(1);
});