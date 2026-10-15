/**
 * `[MAPSCARD]` blocks (plugins/plugin-maps/src/card.ts) render only in the
 * dashboard; every connector-facing projection must degrade them instead of
 * shipping the raw JSON (a Discord place reply ended in the card body).
 */

import { describe, expect, it } from "vitest";
import { stripDashboardOnlyMarkers } from "../src/messaging/interaction-dashboard-markers";
import { parseInteractionBlocks } from "../src/messaging/interaction-parse";

const place = {
	name: "Blue Bottle Coffee",
	latitude: 37.78,
	longitude: -122.4,
	provider: "eliza-cloud",
	providerPlaceId: "p1",
	formattedAddress: "66 Mint St, San Francisco, CA",
	categories: ["cafe"],
};

const card = (body: unknown) =>
	`[MAPSCARD]\n${typeof body === "string" ? body : JSON.stringify(body)}\n[/MAPSCARD]`;

describe("MAPSCARD degradation for connectors", () => {
	it("drops place, places, route and locate cards, keeping their prose", () => {
		const prose = "Blue Bottle Coffee — 66 Mint St, San Francisco, CA";
		const cards = [
			{ kind: "place", place, attribution: null },
			{
				kind: "places",
				query: "coffee",
				places: [place],
				nextCursor: null,
				attribution: null,
			},
			{
				kind: "route",
				origin: place,
				destination: place,
				travelMode: "walk",
				distanceMeters: 10,
				durationSeconds: 60,
				warnings: [],
				attribution: null,
			},
			{ kind: "locate", intent: "place-near", prompt: prose },
		];
		for (const body of cards) {
			expect(stripDashboardOnlyMarkers(`${prose}\n\n${card(body)}`)).toBe(
				prose,
			);
		}
	});

	it("keeps a handoff card's browser link", () => {
		const webUri = "https://www.openstreetmap.org/?mlat=37.78&mlon=-122.4";
		const prose = "Shared Blue Bottle Coffee: geo:37.78,-122.4";
		expect(
			stripDashboardOnlyMarkers(
				`${prose}\n\n${card({
					kind: "handoff",
					handoffKind: "share",
					place,
					geoUri: "geo:37.78,-122.4",
					appleMapsUri: "https://maps.apple.com/?ll=37.78,-122.4",
					webUri,
				})}`,
			),
		).toBe(`${prose}\n\n${webUri}`);
	});

	it("keeps a malformed card body as text without the markers", () => {
		expect(stripDashboardOnlyMarkers(`Here.\n\n${card("not json")}`)).toBe(
			"Here.\n\nnot json",
		);
	});

	it("degrades the card in the connector cleanedText", () => {
		const text = `Blue Bottle Coffee\n\n${card({ kind: "place", place, attribution: null })}`;
		expect(parseInteractionBlocks(text).cleanedText).toBe("Blue Bottle Coffee");
	});
});
