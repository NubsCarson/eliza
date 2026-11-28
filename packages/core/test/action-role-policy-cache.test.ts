import { afterEach, describe, expect, it } from "vitest";
import {
	_resetActionRolePolicyCacheForTests,
	resolveActionRolePolicyRole,
} from "../src/runtime/action-role-policy";

describe("ACTION_ROLE_POLICY cache invalidation on env updates", () => {
	const original = process.env.ACTION_ROLE_POLICY;

	afterEach(() => {
		if (original === undefined) {
			delete process.env.ACTION_ROLE_POLICY;
		} else {
			process.env.ACTION_ROLE_POLICY = original;
		}
		_resetActionRolePolicyCacheForTests();
	});

	it("re-parses when ACTION_ROLE_POLICY is populated after an earlier empty read", () => {
		delete process.env.ACTION_ROLE_POLICY;
		_resetActionRolePolicyCacheForTests();

		expect(resolveActionRolePolicyRole("WEB_SEARCH")).toBeUndefined();

		process.env.ACTION_ROLE_POLICY = JSON.stringify({
			WEB_SEARCH: "GUEST",
			WEB_FETCH: "GUEST",
		});

		expect(resolveActionRolePolicyRole("WEB_SEARCH")).toBe("GUEST");
		expect(resolveActionRolePolicyRole("WEB_FETCH")).toBe("GUEST");
	});
});
