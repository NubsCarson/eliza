import type { Room } from "./types/environment.js";
import { MESSAGE_SOURCE_CLIENT_CHAT } from "./types/message-source.js";
import type { IAgentRuntime } from "./types/runtime.js";

/**
 * Every room in any world that has the agent as a participant and the
 * `client_chat` source. This includes the web conversations (`web-conv-*`) and
 * other client-chat rooms, such as the hash-memory room and the compat chat
 * rooms; callers keep only the web conversations. The lookup does not use a
 * world id: the web-chat world id comes from an agent name, so a room of this
 * agent can be in the world of a different name.
 */
export async function getWebChatRooms(runtime: IAgentRuntime): Promise<Room[]> {
	const rooms = await runtime.getRoomsByIds(
		await runtime.getRoomsForParticipant(runtime.agentId),
	);
	return rooms.filter((room) => room.source === MESSAGE_SOURCE_CLIENT_CHAT);
}
