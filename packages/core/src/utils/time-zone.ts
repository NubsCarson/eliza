/**
 * The "+HH:MM" UTC offset of an IANA time zone at an instant. Intl's
 * longOffset renders "GMT" for UTC and "GMT±HH:MM" otherwise; any other form,
 * such as a historical seconds offset, returns undefined.
 */
export function timeZoneOffsetAt(
	instant: Date,
	timeZone: string,
): string | undefined {
	const value = new Intl.DateTimeFormat("en-US", {
		timeZone,
		timeZoneName: "longOffset",
	})
		.formatToParts(instant)
		.find((part) => part.type === "timeZoneName")?.value;
	if (value === "GMT") return "+00:00";
	return /^GMT([+-]\d{2}:\d{2})$/.exec(value ?? "")?.[1];
}
