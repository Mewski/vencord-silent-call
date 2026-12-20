/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Mewski
 */

// Stable Discord channel type constants
export const CHANNEL_TYPE_DM = 1;
export const CHANNEL_TYPE_GROUP_DM = 3;

// Window after starting/joining a call during which Discord's automatic ring fires
export const AUTO_RING_WINDOW_MS = 15_000;

const RING_URL_RE = /\/channels\/(\d+)\/call\/ring(?:$|[?#])/;

export type RingChoice =
    | { mode: "all"; }
    | { mode: "none"; }
    | { mode: "only"; recipients: string[]; };

export interface RingScopeSettings {
    isEnabled: boolean;
    silenceGroupCalls: boolean;
    silenceDMCalls: boolean;
}

export type RingDecision =
    | { action: "pass"; reason: "manual" | "picker-all" | "not-in-scope"; }
    | { action: "drop"; reason: "picker-none" | "silent-mode"; }
    | { action: "rewrite"; recipients: string[]; reason: "picker-only"; };

export interface RingDecisionInput {
    channelId: string;
    channelType: number | undefined;
    targeted: boolean;
    settings: RingScopeSettings;
}

export function extractRingChannelId(url: string): string | null {
    const match = RING_URL_RE.exec(url);
    return match ? match[1] : null;
}

/** A ring naming specific users ("Ring to Call") is deliberate. */
export function isTargetedRingBody(body: unknown): boolean {
    if (typeof body !== "object" || body === null || !("recipients" in body)) return false;
    const { recipients } = body as { recipients?: unknown; };
    return Array.isArray(recipients) && recipients.length > 0;
}

export class RingTracker {
    private readonly pendingStarts = new Map<string, number>();
    private readonly pendingChoices = new Map<string, { choice: RingChoice; at: number; }>();
    private readonly now: () => number;
    private readonly windowMs: number;

    constructor(now: () => number = Date.now, windowMs: number = AUTO_RING_WINDOW_MS) {
        this.now = now;
        this.windowMs = windowMs;
    }

    markCallStart(channelId: string): void {
        if (channelId) this.pendingStarts.set(channelId, this.now());
    }

    setPickerChoice(channelId: string, choice: RingChoice): void {
        if (channelId) this.pendingChoices.set(channelId, { choice, at: this.now() });
    }

    clear(): void {
        this.pendingStarts.clear();
        this.pendingChoices.clear();
    }

    private takeFreshStart(channelId: string): boolean {
        const at = this.pendingStarts.get(channelId);
        if (at === undefined) return false;
        this.pendingStarts.delete(channelId);
        return this.now() - at <= this.windowMs;
    }

    private takeFreshChoice(channelId: string): RingChoice | null {
        const entry = this.pendingChoices.get(channelId);
        if (entry === undefined) return null;
        this.pendingChoices.delete(channelId);
        return this.now() - entry.at <= this.windowMs ? entry.choice : null;
    }

    decide(input: RingDecisionInput): RingDecision {
        // Always consume marks so stale state cannot bleed into later manual rings.
        const freshStart = this.takeFreshStart(input.channelId);
        const choice = this.takeFreshChoice(input.channelId);

        if (input.targeted || (!freshStart && choice === null)) {
            return { action: "pass", reason: "manual" };
        }

        if (choice !== null) {
            if (choice.mode === "all") return { action: "pass", reason: "picker-all" };
            if (choice.mode === "only" && choice.recipients.length > 0) {
                return { action: "rewrite", recipients: choice.recipients, reason: "picker-only" };
            }
            return { action: "drop", reason: "picker-none" };
        }

        const inScope = input.settings.isEnabled && (
            input.channelType === CHANNEL_TYPE_GROUP_DM ? input.settings.silenceGroupCalls :
            input.channelType === CHANNEL_TYPE_DM ? input.settings.silenceDMCalls :
            false
        );

        return inScope
            ? { action: "drop", reason: "silent-mode" }
            : { action: "pass", reason: "not-in-scope" };
    }
}
