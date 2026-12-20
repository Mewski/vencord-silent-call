/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Mewski
 * SPDX-License-Identifier: MIT
 */

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { ApplicationCommandInputType, sendBotMessage } from "@api/Commands";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { IconComponent, OptionType } from "@utils/types";
import { Channel, RestAPI as RestAPIType } from "@vencord/discord-types";
import {
    ChannelStore,
    ContextMenuApi,
    FluxDispatcher,
    Menu,
    React,
    RelationshipStore,
    RestAPI,
    SelectedChannelStore,
    UserStore,
    useState,
} from "@webpack/common";
import type { MouseEvent as ReactMouseEvent } from "react";

import {
    CHANNEL_TYPE_DM,
    CHANNEL_TYPE_GROUP_DM,
    extractRingChannelId,
    isTargetedRingBody,
    RingChoice,
    RingTracker,
} from "./ringPolicy";

const CALL_BUTTON_SELECTOR = '[aria-label="Start Voice Call"], [aria-label="Start Video Call"]';

const settings = definePluginSettings({
    isEnabled: {
        type: OptionType.BOOLEAN,
        description: "Enable silent call mode (toggled by the chat bar icon, context menu, or /silentcall)",
        default: true,
    },
    silenceGroupCalls: {
        type: OptionType.BOOLEAN,
        description: "Don't ring members when you start a Group DM call",
        default: true,
    },
    silenceDMCalls: {
        type: OptionType.BOOLEAN,
        description: "Don't ring the other person when you start a 1-on-1 DM call",
        default: false,
    },
    showIcon: {
        type: OptionType.BOOLEAN,
        description: "Show the silent call toggle icon in the chat bar",
        default: true,
    },
    debugLogs: {
        type: OptionType.BOOLEAN,
        description: "Log ring decisions to the DevTools console",
        default: false,
    },
});

const logger = new Logger("SilentCall");
const tracker = new RingTracker();

type PostFn = RestAPIType["post"];
type RestRequestObject = Exclude<Parameters<PostFn>[0], string>;
type RingRequest = RestRequestObject & { body?: Record<string, unknown>; };

let originalPost: PostFn | null = null;
let active = false;

function isRequestObject(req: unknown): req is RingRequest {
    return typeof req === "object" && req !== null && "url" in req && typeof req.url === "string";
}

function getRequestUrl(req: unknown): string | undefined {
    if (typeof req === "string") return req;
    return isRequestObject(req) ? req.url : undefined;
}

function logDebug(message: string, details: Record<string, unknown>) {
    if (settings.store.debugLogs) logger.info(message, details);
}

const wrappedPost: PostFn = function (this: unknown, data) {
    let nextData = data;
    if (active) {
        const url = getRequestUrl(data);
        const channelId = url ? extractRingChannelId(url) : null;
        if (channelId) {
            let channelType: number | undefined;
            try {
                channelType = ChannelStore.getChannel(channelId)?.type;
            } catch {
                channelType = undefined;
            }

            const targeted = isRequestObject(data) && isTargetedRingBody(data.body);
            const decision = tracker.decide({
                channelId,
                channelType,
                targeted,
                settings: {
                    isEnabled: settings.store.isEnabled,
                    silenceGroupCalls: settings.store.silenceGroupCalls,
                    silenceDMCalls: settings.store.silenceDMCalls,
                },
            });

            logDebug("ring request", { channelId, channelType, targeted, decision });

            if (decision.action === "drop") {
                return Promise.resolve({ ok: true, status: 204, body: null, headers: {}, text: "" });
            }
            if (decision.action === "rewrite" && isRequestObject(data)) {
                nextData = { ...data, body: { ...data.body, recipients: decision.recipients } };
            }
        }
    }
    return originalPost!.call(this, nextData);
};

function onVoiceChannelSelect({ channelId }: { channelId?: string | null; }) {
    if (channelId) tracker.markCallStart(channelId);
}

function onCallButtonClick(e: MouseEvent) {
    const button = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>(CALL_BUTTON_SELECTOR);
    if (!button) return;
    const channelId = SelectedChannelStore.getChannelId();
    if (channelId) tracker.markCallStart(channelId);
}

function startPickedCall(channelId: string, choice: RingChoice, button: HTMLElement) {
    const target = button.isConnected ? button : document.querySelector<HTMLElement>(CALL_BUTTON_SELECTOR);
    if (!target) {
        logger.error("call button disappeared; not starting call");
        return;
    }

    tracker.setPickerChoice(channelId, choice);
    logDebug("picker starting call", { channelId, choice });
    target.click();
}

function RingPickerMenu({ channel, button }: { channel: Channel; button: HTMLElement; }) {
    const [picked, setPicked] = useState<string[]>([]);
    const toggleMember = (id: string) =>
        setPicked(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

    const members = channel.recipients.map(id => {
        const user = UserStore.getUser(id);
        return {
            id,
            name: RelationshipStore.getNickname(id) ?? user?.globalName ?? user?.username ?? id,
            friend: RelationshipStore.isFriend(id),
        };
    });

    return (
        <Menu.Menu
            navId="silent-call-ring-picker"
            onClose={() => FluxDispatcher.dispatch({ type: "CONTEXT_MENU_CLOSE" })}
            aria-label="Ring who?"
        >
            <Menu.MenuGroup label="Ring who?">
                {members.map(member => (
                    <Menu.MenuCheckboxItem
                        key={member.id}
                        id={`sc-ring-${member.id}`}
                        label={member.friend ? member.name : `${member.name} (not a friend)`}
                        checked={picked.includes(member.id)}
                        disabled={!member.friend}
                        action={() => toggleMember(member.id)}
                    />
                ))}
            </Menu.MenuGroup>
            <Menu.MenuSeparator />
            <Menu.MenuGroup>
                <Menu.MenuItem
                    id="sc-start-call"
                    label={picked.length ? `Start call and ring ${picked.length}` : "Start call without ringing"}
                    action={() =>
                        startPickedCall(
                            channel.id,
                            picked.length ? { mode: "only", recipients: picked } : { mode: "none" },
                            button,
                        )}
                />
                <Menu.MenuItem
                    id="sc-start-call-all"
                    label="Start call and ring everyone"
                    action={() => startPickedCall(channel.id, { mode: "all" }, button)}
                />
            </Menu.MenuGroup>
        </Menu.Menu>
    );
}

function onCallButtonContextMenu(e: MouseEvent) {
    const button = (e.target instanceof Element ? e.target : null)?.closest<HTMLElement>(CALL_BUTTON_SELECTOR);
    if (!button) return;

    const channel = ChannelStore.getChannel(SelectedChannelStore.getChannelId());
    if (channel?.type !== CHANNEL_TYPE_GROUP_DM) return;

    e.preventDefault();
    e.stopPropagation();
    // Native DOM MouseEvent carries the target/clientX/clientY fields openContextMenu reads.
    const menuEvent = e as unknown as ReactMouseEvent;
    ContextMenuApi.openContextMenu(menuEvent, () => <RingPickerMenu channel={channel} button={button} />);
}

const SilentCallIcon: IconComponent = ({ height = 20, width = 20, className, children }) => (
    <svg width={width} height={height} className={className} viewBox="0 0 24 24">
        <path
            fill="currentColor"
            mask={children ? "url(#silent-call-mask)" : undefined}
            d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2Z"
        />
        {children}
    </svg>
);

function SilentCallActiveIcon() {
    return (
        <SilentCallIcon>
            <mask id="silent-call-mask">
                <path fill="#fff" d="M0 0h24v24H0Z" />
                <path stroke="#000" strokeWidth="5" d="M0 24 24 0" transform="translate(-1, -1)" />
            </mask>
            <path fill="var(--status-danger)" d="m21.178 1.70703 1.414 1.414L4.12103 21.593l-1.414-1.415L21.178 1.70703Z" />
        </SilentCallIcon>
    );
}

const SilentCallToggle: ChatBarButtonFactory = ({ isMainChat, channel }) => {
    const { isEnabled, showIcon, silenceGroupCalls, silenceDMCalls } = settings.use([
        "isEnabled",
        "showIcon",
        "silenceGroupCalls",
        "silenceDMCalls",
    ]);

    if (!isMainChat || !showIcon) return null;

    const inChannelScope =
        (channel.type === CHANNEL_TYPE_GROUP_DM && silenceGroupCalls) ||
        (channel.type === CHANNEL_TYPE_DM && silenceDMCalls);

    if (!inChannelScope) return null;

    return (
        <ChatBarButton
            tooltip={isEnabled ? "Silent Call: ON (won't ring)" : "Silent Call: OFF (rings normally)"}
            onClick={() => { settings.store.isEnabled = !settings.store.isEnabled; }}
        >
            {isEnabled ? <SilentCallActiveIcon /> : <SilentCallIcon />}
        </ChatBarButton>
    );
};

const patchGroupDmContext: NavContextMenuPatchCallback = (children, { channel }) => {
    if (!channel || channel.type !== CHANNEL_TYPE_GROUP_DM) return;

    children.push(
        <Menu.MenuSeparator key="vc-silent-call-sep" />,
        <Menu.MenuCheckboxItem
            key="vc-silent-call-toggle"
            id="vc-silent-call-toggle"
            label="Silent Call (Don't Ring)"
            checked={settings.store.isEnabled}
            action={() => { settings.store.isEnabled = !settings.store.isEnabled; }}
        />
    );
};

function attachListeners() {
    FluxDispatcher.subscribe("VOICE_CHANNEL_SELECT", onVoiceChannelSelect);
    document.addEventListener("click", onCallButtonClick, true);
    document.addEventListener("contextmenu", onCallButtonContextMenu, true);
}

function detachListeners() {
    FluxDispatcher.unsubscribe("VOICE_CHANNEL_SELECT", onVoiceChannelSelect);
    document.removeEventListener("click", onCallButtonClick, true);
    document.removeEventListener("contextmenu", onCallButtonContextMenu, true);
}

export default definePlugin({
    name: "SilentCall",
    description: "Start Group DM (and optional DM) calls without ringing everyone. Right-click the call button in a Group DM to pick who gets rung.",
    authors: [{ name: "Mewski", id: 0n }],
    settings,

    contextMenus: {
        "gdm-context": patchGroupDmContext,
    },

    chatBarButton: {
        icon: SilentCallIcon,
        render: SilentCallToggle,
    },

    toolboxActions: {
        "Toggle Silent Call": () => {
            settings.store.isEnabled = !settings.store.isEnabled;
        },
    },

    commands: [{
        name: "silentcall",
        description: "Toggle silent call mode",
        inputType: ApplicationCommandInputType.BUILT_IN,
        options: [],
        execute(_, ctx) {
            settings.store.isEnabled = !settings.store.isEnabled;
            sendBotMessage(ctx.channel.id, {
                content: `Silent Call **${settings.store.isEnabled ? "enabled" : "disabled"}**`,
            });
        },
    }],

    start() {
        if (originalPost) {
            active = true;
            attachListeners();
            logger.info("re-enabled ring interception");
            return;
        }

        let post: unknown;
        try {
            post = RestAPI?.post;
        } catch (e) {
            logger.error("could not find Discord's HTTP module; plugin inactive", e);
            return;
        }

        if (typeof post !== "function") {
            logger.error("RestAPI.post is not a function; plugin inactive");
            return;
        }

        try {
            originalPost = post as PostFn;
            RestAPI.post = wrappedPost;
        } catch (e) {
            originalPost = null;
            logger.error("RestAPI.post is not writable; plugin inactive", e);
            return;
        }

        active = true;
        attachListeners();
        logger.info("intercepting call ring requests");
    },

    stop() {
        active = false;
        tracker.clear();
        if (!originalPost) return;

        detachListeners();

        // Only restore if we are still the outermost wrapper to avoid clobbering other plugins.
        if (RestAPI.post === wrappedPost) {
            try {
                RestAPI.post = originalPost;
                originalPost = null;
            } catch (e) {
                logger.error("failed to restore RestAPI.post", e);
            }
        }

        logger.info("stopped intercepting call ring requests");
    },
});
