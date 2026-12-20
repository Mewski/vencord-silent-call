import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AUTO_RING_WINDOW_MS,
    CHANNEL_TYPE_DM,
    CHANNEL_TYPE_GROUP_DM,
    createPostWrapper,
    extractRingChannelId,
    isTargetedRingBody,
    RingTracker,
} from "../silentCall/ringPolicy.ts";

const defaultSettings = {
    isEnabled: true,
    silenceGroupCalls: true,
    silenceDMCalls: false,
};

describe("extractRingChannelId", () => {
    it("matches relative, versioned, and query-bearing ring URLs", () => {
        assert.equal(extractRingChannelId("/channels/123456789/call/ring"), "123456789");
        assert.equal(extractRingChannelId("/api/v9/channels/987654321/call/ring?foo=1"), "987654321");
        assert.equal(extractRingChannelId("https://discord.com/api/v9/channels/42/call/ring#hash"), "42");
    });

    it("ignores non-ring call endpoints", () => {
        assert.equal(extractRingChannelId("/channels/123456789/call"), null);
        assert.equal(extractRingChannelId("/channels/123456789/call/stop-ringing"), null);
        assert.equal(extractRingChannelId("/channels/abc/call/ring"), null);
    });
});

describe("isTargetedRingBody", () => {
    it("detects non-empty recipient arrays as targeted manual rings", () => {
        assert.equal(isTargetedRingBody({ recipients: ["111"] }), true);
        assert.equal(isTargetedRingBody({ recipients: ["111", "222"] }), true);
    });

    it("treats null, empty, or missing recipients as untargeted", () => {
        assert.equal(isTargetedRingBody({ recipients: null }), false);
        assert.equal(isTargetedRingBody({ recipients: [] }), false);
        assert.equal(isTargetedRingBody({}), false);
        assert.equal(isTargetedRingBody(null), false);
    });
});

describe("RingTracker", () => {
    it("drops automatic ring on Group DM call start when enabled", () => {
        let t = 1_000;
        const tracker = new RingTracker(() => t);
        tracker.markCallStart("100");
        t += 500;

        const decision = tracker.decide({
            channelId: "100",
            channelType: CHANNEL_TYPE_GROUP_DM,
            targeted: false,
            settings: defaultSettings,
        });

        assert.deepEqual(decision, { action: "drop", reason: "silent-mode" });
    });

    it("passes 1-on-1 DM ring when silenceDMCalls is off, drops when on", () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.markCallStart("200");

        assert.deepEqual(
            tracker.decide({
                channelId: "200",
                channelType: CHANNEL_TYPE_DM,
                targeted: false,
                settings: defaultSettings,
            }),
            { action: "pass", reason: "not-in-scope" },
        );

        tracker.markCallStart("200");
        assert.deepEqual(
            tracker.decide({
                channelId: "200",
                channelType: CHANNEL_TYPE_DM,
                targeted: false,
                settings: { ...defaultSettings, silenceDMCalls: true },
            }),
            { action: "drop", reason: "silent-mode" },
        );
    });

    it("passes all calls when master toggle isEnabled is off", () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.markCallStart("100");

        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: { ...defaultSettings, isEnabled: false },
            }),
            { action: "pass", reason: "not-in-scope" },
        );
    });

    it("always passes deliberate targeted rings even inside the auto-ring window", () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.markCallStart("100");

        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: true,
                settings: defaultSettings,
            }),
            { action: "pass", reason: "manual" },
        );
    });

    it("expires stale call-start marks after the auto-ring window", () => {
        let t = 1_000;
        const tracker = new RingTracker(() => t);
        tracker.markCallStart("100");
        t += AUTO_RING_WINDOW_MS + 1;

        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: defaultSettings,
            }),
            { action: "pass", reason: "manual" },
        );
    });

    it("consumes call-start mark once so a subsequent manual ring passes", () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.markCallStart("100");

        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: defaultSettings,
            }),
            { action: "drop", reason: "silent-mode" },
        );

        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: defaultSettings,
            }),
            { action: "pass", reason: "manual" },
        );
    });

    it("honors explicit Ring Picker choices over settings", () => {
        const tracker = new RingTracker(() => 1_000);

        // Ring only selected users even when silent mode is off
        tracker.setPickerChoice("100", { mode: "only", recipients: ["u1", "u2"] });
        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: { ...defaultSettings, isEnabled: false },
            }),
            { action: "rewrite", recipients: ["u1", "u2"], reason: "picker-only" },
        );

        // Ring everyone even when silent mode is on
        tracker.setPickerChoice("100", { mode: "all" });
        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: defaultSettings,
            }),
            { action: "pass", reason: "picker-all" },
        );

        // Start silently even when silent mode is off
        tracker.setPickerChoice("100", { mode: "none" });
        assert.deepEqual(
            tracker.decide({
                channelId: "100",
                channelType: CHANNEL_TYPE_GROUP_DM,
                targeted: false,
                settings: { ...defaultSettings, isEnabled: false },
            }),
            { action: "drop", reason: "picker-none" },
        );
    });
});

describe("createPostWrapper", () => {
    it("forwards all extra arguments (like MessageQueue callback) and this binding on non-ring POSTs", () => {
        const tracker = new RingTracker(() => 1_000);
        let receivedThis: unknown;
        let receivedArgs: unknown[] = [];

        const original = function (this: unknown, ...args: unknown[]) {
            receivedThis = this;
            receivedArgs = args;
            return "ok";
        };

        const wrapped = createPostWrapper(original, {
            isActive: () => true,
            getChannelType: () => CHANNEL_TYPE_GROUP_DM,
            getSettings: () => defaultSettings,
            tracker,
        });

        const ctx = { tag: "rest-api" };
        const req = { url: "/channels/100/messages", body: { content: "hi" } };
        const cb = () => {};
        const result = wrapped.call(ctx, req, cb, "extra");

        assert.equal(result, "ok");
        assert.equal(receivedThis, ctx);
        assert.deepEqual(receivedArgs, [req, cb, "extra"]);
    });

    it("preserves extra arguments when rewriting recipients on a picked ring", () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.setPickerChoice("100", { mode: "only", recipients: ["u1"] });

        let receivedArgs: unknown[] = [];
        const original = (...args: unknown[]) => {
            receivedArgs = args;
            return "rewritten";
        };

        const wrapped = createPostWrapper(original, {
            isActive: () => true,
            getChannelType: () => CHANNEL_TYPE_GROUP_DM,
            getSettings: () => defaultSettings,
            tracker,
        });

        const cb = () => {};
        const req = { url: "/channels/100/call/ring", body: { recipients: null } };
        const result = wrapped(req, cb);

        assert.equal(result, "rewritten");
        assert.equal(receivedArgs.length, 2);
        assert.deepEqual(receivedArgs[0], { url: "/channels/100/call/ring", body: { recipients: ["u1"] } });
        assert.equal(receivedArgs[1], cb);
    });

    it("drops automatic Group DM rings without calling originalPost", async () => {
        const tracker = new RingTracker(() => 1_000);
        tracker.markCallStart("100");

        let called = false;
        const wrapped = createPostWrapper(
            () => {
                called = true;
                return Promise.resolve("should-not-run");
            },
            {
                isActive: () => true,
                getChannelType: () => CHANNEL_TYPE_GROUP_DM,
                getSettings: () => defaultSettings,
                tracker,
            },
        );

        const res = await wrapped({ url: "/channels/100/call/ring", body: { recipients: null } });
        assert.equal(called, false);
        assert.deepEqual(res, { ok: true, status: 204, body: null, headers: {}, text: "" });
    });
});
