/**
 * Runtime declaration for the managed Cloud Notes view: one agent-drivable
 * view backed by a durable per-agent service, delegating navigation and
 * interaction transport to the shared VIEWS system.
 */

import {
  type ContextDefinition,
  promoteSubactionsToActions,
  registerDirectActionRoutingRule,
} from "@elizaos/core";
import type { HttpPlugin as Plugin } from "@elizaos/host/protocol";
import { notesAction } from "./action.js";
import { NOTES_CAPABILITIES } from "./capabilities.js";
import { serverInteract } from "./interact.js";
import { namedNotesProvider, notesProvider } from "./provider.js";
import { notesRoutes } from "./routes.js";
import { NotesService } from "./service.js";
import { NOTES_SURFACE } from "./surface.js";

/**
 * Stage 1 classifies a turn into registered CONTEXTS, not actions: a context
 * the taxonomy lacks is a request Stage 1 cannot name, however well the action
 * itself advertises. Without this entry, "what notes do i have?" classified
 * into documents/contacts/memory and the NOTES action was never a candidate —
 * the read then honestly reported an absence from the wrong store.
 *
 * The Stage 1 catalog renders only this hint, beside `tasks` advertising
 * reminders. It therefore names the dictation verbs and the boundary: "jot
 * this down: get a birthday card saturday" is a note whose date is content,
 * not a reminder request.
 */
const NOTES_CONTEXT: ContextDefinition = {
  id: "notes",
  aliases: ["note"],
  label: "Notes",
  description:
    "The user's saved notes: things to jot or write down, read back, search, edit or delete. A note is not a todo, reminder or calendar event; dates and times in note text are content unless a reminder or event is explicitly requested.",
  descriptionCompressed:
    "Jot/write down, read back notes; dates in notes are content, not reminders.",
  sensitivity: "personal",
  cacheScope: "agent",
  roleGate: { minRole: "OWNER" },
};

/**
 * Conversational lead-ins stripped before matching a command ("hey X,", "ok,",
 * "also", "could u pls", "i need you to", "help me"). Mirrors LifeOps'
 * reminder-route DIRECT_REQUEST_LEAD_IN, plus bare greetings and the chat
 * spellings u/pls/plz; copied rather than imported because Notes does not
 * depend on LifeOps.
 */
const DIRECT_REQUEST_LEAD_IN =
  /^(?:(?:(?:hey|hi|hello)(?:\s+[\p{L}'’-]+)?[,!]|(?:hey|hi|hello|okay|ok|alright|also|and|then)[,!]?|please|pls|plz|(?:can|could|would|will)\s+(?:you|u)(?:\s+(?:please|pls|plz))?|i\s+(?:need|want)\s+(?:(?:you|u)\s+)?to|i(?:['’]d|\s+would)\s+like\s+(?:(?:you|u)\s+)?to|i\s+was\s+hoping\s+(?:you|u)\s+could|help\s+me)\s+)+/iu;

/**
 * A direct note-creation command: the literal create/save/add-a-note form plus
 * the everyday dictation phrasings ("jot this down:", "make a note to …",
 * "note for me:"). Those are the ones that carry a date and otherwise lose the
 * turn to reminders. A bare "jot down" needs a delimiter, since "jot down some
 * ideas" is drafting.
 */
const NOTE_CREATE_COMMAND =
  /^(?:(?:create|save|add)\s+(?:(?:a|an|my|new)\s+)*notes?(?:\s|$|[,:])|(?:jot|write)\s+(?:this|that|it|these|those)\s+down(?=\s|$|[,.:;!?-])|(?:jot|write)\s+down\s*(?::|[–—]|-+\s)|(?:make|take)\s+a\s+(?:quick\s+)?note(?=\s|$|[,.:;!?])|note\s+(?:for|to)\s+(?:me|myself|self)\s*[:\-–—])/iu;

/**
 * Where the command ends and the dictated note begins: a colon (not a clock
 * time's), a spaced or long dash, or an opening double quote. Whatever follows
 * is note content, so "Save a note: remind me to call mom" is still a note.
 */
const DICTATION_DELIMITER = /(?<!\d):|:(?!\d)|\s-+\s|[–—"“]/u;

/**
 * Command wording that asks for something other than a plain saved note.
 * "make a note to remind me at 5" also asks for a reminder, and forcing it into
 * the note route would bury that request; ordinary routing can select both
 * domains. Matched against the command only, never the dictated note.
 */
const NON_NOTE_REQUEST: readonly RegExp[] = [
  // Another store or a schedule: "remind me", "set an alarm", "on my
  // calendar", "jot that down as a todo".
  /\b(?:remind\s+(?:me|myself)|(?:set|add|create|schedule)\s+(?:(?:a|an|my)\s+)?(?:reminder|alarm)|(?:on|in|to)\s+(?:my|the)\s+calendar|as\s+an?\s+(?:to[-\s]?do|task|reminder|event|appointment))\b/iu,
  // Another place: "write it down in the shared google doc" (but not "in my
  // notes" or "in a note").
  /\b(?:down\s+(?:in|into|on|onto)|note\s+(?:in|into))\s+(?:the|a|an|my|our|your|this|that)\s+(?!(?:[\p{L}'’-]+\s+){0,2}notes?\b)/iu,
  // The idiom "take a note from someone's book".
  /\btake\s+a\s+note\s+(?:from|out\s+of)\s+\S+\s+book\b/iu,
  // Withdrawn on the spot: "jot this down? just kidding".
  /\b(?:just\s+kidding|jk|never\s*mind|nvm)\b|[?!.,;]\s*(?:actually\s+)?(?:disregard|ignore|cancel|scratch|forget)\s+(?:it|this|that)\b/iu,
];

function isDirectNoteCreateRequest(text: string): boolean {
  const request = text.trim().replace(DIRECT_REQUEST_LEAD_IN, "");
  if (!NOTE_CREATE_COMMAND.test(request)) return false;
  const command = request.split(DICTATION_DELIMITER, 1)[0] ?? request;
  return !NON_NOTE_REQUEST.some((pattern) => pattern.test(command));
}

export const notesPlugin: Plugin = {
  name: "@elizaos/plugin-notes",
  description:
    "Managed Cloud Notes view with durable agent-driven CRUD and view switching.",
  contexts: ["notes"],
  async init(_config, runtime) {
    runtime.contexts.tryRegister(NOTES_CONTEXT);
    registerDirectActionRoutingRule(runtime, {
      id: "notes.create",
      actionNames: ["NOTES_CREATE"],
      requiredActionTags: ["resource:notes", "capability:write"],
      contexts: ["notes"],
      // A backend save does not depend on an open Notes view. Only direct
      // creation commands seed this operation; drafting, reported speech,
      // explanations, reminders and other CRUD requests retain ordinary routing.
      matches: isDirectNoteCreateRequest,
    });
    registerDirectActionRoutingRule(runtime, {
      id: "notes.read",
      actionNames: ["NOTES_LIST"],
      requiredActionTags: ["resource:notes", "capability:read"],
      contexts: ["notes"],
      // Explicit store reads need current records; ordinary recall can still
      // answer from supplied evidence. The list operation supports a title filter.
      matches: (text) =>
        /^\s*(?:please\s+)?(?:read|list|search|find|look\s+up)\s+(?:(?:a|the|my|all|saved|latest)\s+)*notes?(?:\s|$|[,:])/iu.test(
          text,
        ),
    });
  },
  actions: [
    ...promoteSubactionsToActions(notesAction, {
      overrides: {
        list: {
          description:
            "Read current saved notes, including their IDs, exact titles/bodies and timestamps. Use content for a title/topic filter, noteId for an exact ID, and dateRange whenever the user requests creation/update date bounds. Pass that window in this read rather than listing all notes and filtering in the reply. Filters combine; omit all for the full list. The result contains every matching note and the applied date window unless latestBy explicitly selects the newest createdAt or updatedAt instant; all ties remain. Resolve that basis from user wording/context and state it; bare latest has no automatic default. Saved-note provider text has no timestamps; restoring it cannot answer a date question. This operation does not change notes or open their view.",
          parameters: notesAction.parameters?.map((parameter) =>
            parameter.name === "content"
              ? {
                  ...parameter,
                  description:
                    "Optional title/topic text filter. Omit for all notes or recency selection without a title/topic; use latestBy for its explicit timestamp basis and dateRange for date bounds. Dates are not text-search terms. Use noteId instead for an exact ID.",
                }
              : parameter,
          ),
        },
        create: {
          description:
            "Create the note the user asked to save. Separate note content from instructions about the app or the operation. Quotation marks that delimit a supplied title/body are not part of that value unless the user asks to include them; preserve quotes within the content and explicitly requested outer quotes. Preserve the selected content's punctuation, whitespace and line breaks exactly. If an unquoted trailing phrase could be either note content or an app instruction, ask which before writing instead of guessing. Put a separately supplied title and body in content joined by one newline. Creating a note does not open Notes; navigate separately only when requested.",
        },
        get: { similes: ["NOTES_GET_NOTE"] },
        patch: {
          description:
            "Update one note. Required target identifies it by id or text. Use the user's identifying text when they name a note; if multiple records match, ask which one. An ID in the index is not evidence the user selected that record. Repairing edit arguments must not replace an ambiguous title with a guessed ID. For field replacement supply changes entries (field, value) and expectedRevision from the complete note snapshot used to prepare this edit. Never guess the revision. Any intervening Notes mutation, including deleting another note, requires a fresh complete read and reconciliation. Omitted fields remain unchanged; replacing a body does not require rewriting its title. Preserve exact user wording. For a literal word/substring substitution use NOTES_UPDATE with textEdit instead; its unique-match atomic operation needs no preliminary read or revision.",
        },
      },
    }),
  ],
  providers: [notesProvider, namedNotesProvider],
  services: [NotesService],
  routes: notesRoutes,
  views: [
    {
      id: "notes",
      label: "Notes",
      roleGate: { minRole: "OWNER" },
      description:
        "Durable notes that the user and agent can create, read, update, and delete.",
      icon: "StickyNote",
      path: "/notes",
      order: 920,
      viewKind: "release",
      modalities: ["gui"],
      tags: [
        "notes",
        "notepad",
        "sticky notes",
        "scratchpad",
        "view switching",
      ],
      responseContext: { primaryContext: "notes" },
      bundlePath: "dist/views/bundle.js",
      componentExport: "NotesView",
      surface: NOTES_SURFACE,
      capabilities: NOTES_CAPABILITIES,
      relatedActions: ["NOTES"],
      serverInteract,
      visibleInManager: true,
      desktopTabEnabled: true,
    },
  ],
  async dispose(runtime) {
    await runtime.getService<NotesService>(NotesService.serviceType)?.stop();
  },
};
export default notesPlugin;
