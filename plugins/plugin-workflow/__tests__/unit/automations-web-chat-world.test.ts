import { describe, expect, test } from 'bun:test';
import { type AgentRuntime, stringToUuid } from '@elizaos/core';
import { buildAutomationListResponse } from '../../src/lib/automations-builder';

describe('Automation rooms', () => {
  test('lists rooms from the id-keyed web-chat world and the legacy name-keyed one', async () => {
    const agentId = '00000000-0000-4000-8000-000000000002';
    const draftRoom = (draftId: string) => ({
      id: stringToUuid(`web-conv-${draftId}`),
      name: `Draft ${draftId}`,
      metadata: {
        ownership: { ownerId: 'owner' },
        webConversation: { conversationId: draftId, scope: 'automation-draft', draftId },
      },
    });
    const roomsByWorld = new Map<string, ReturnType<typeof draftRoom>[]>([
      [stringToUuid(`${agentId}-web-chat-world`), [draftRoom('id-keyed')]],
      [stringToUuid('QA-web-chat-world'), [draftRoom('name-keyed')]],
    ]);
    const runtime = {
      agentId,
      character: { name: 'QA' },
      getRooms: async (worldId: string) => roomsByWorld.get(worldId) ?? [],
      getTasks: async () => [],
      getService: () => null,
    } as unknown as AgentRuntime;

    const response = await buildAutomationListResponse(runtime, 'owner');

    expect(
      response.automations
        .filter((item) => item.type === 'automation_draft')
        .map((item) => item.draftId)
        .sort()
    ).toEqual(['id-keyed', 'name-keyed']);
  });
});
