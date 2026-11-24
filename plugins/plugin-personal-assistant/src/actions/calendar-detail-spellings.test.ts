/**
 * The personal assistant registers its own Calendar family over the Calendar
 * plugin's `details` schemas, and it is the family a phone's planner is
 * offered. It is held to the same spelling contract as the standalone one.
 * Its update and delete tools name their event with targetKind/target, so
 * they take the Calendar plugin's locator-sized details schemas, which carry
 * the planner's spelling alone; the umbrella CALENDAR keeps every spelling.
 */
import {
  type DetailFieldName,
  describeCalendarDetailSpellings,
  TOOL_DETAIL_FIELDS,
} from "../../../plugin-calendar/test/calendar-detail-spellings-contract.ts";
import { personalAssistantPlugin } from "../plugin.ts";

const TARGET_LOCATOR_FIELDS = [
  "date",
  "timeZone",
  "mode",
  "side",
  "recurrenceScope",
  "notifyAttendees",
  "calendarId",
  "grantId",
] as const satisfies readonly DetailFieldName[];

describeCalendarDetailSpellings(personalAssistantPlugin.actions ?? [], {
  ...TOOL_DETAIL_FIELDS,
  CALENDAR_UPDATE_EVENT: {
    fields: [
      ...TARGET_LOCATOR_FIELDS,
      "start",
      "end",
      "durationMinutes",
      "description",
      "location",
      "clearFields",
      "recurrence",
      "newTitle",
    ],
    everySpelling: false,
  },
  CALENDAR_DELETE_EVENT: {
    fields: [...TARGET_LOCATOR_FIELDS, "confirmed"],
    everySpelling: false,
  },
});
