/*
 * GuildDock: your servers as a dock along the bottom or down the left of the screen, magnifying under
 * the mouse like the macOS Dock.
 *
 *  - Hover: the servers under the mouse grow and their neighbours ease aside; the shelf stretches to
 *    fit. Moving off the dock shrinks them back in place.
 *  - Click a server to open it (back to the channel you were last in). Click a folder to open it in
 *    the dock (its servers slide out next to it); click it again to close it.
 *  - Right-click a server for Discord's usual server menu.
 *  - Drag servers and folders to move them (into and out of folders too); the order is saved to your
 *    Discord settings like moving them in Discord's own list.
 *  - More servers than fit: the DM button stays put and the servers scroll, one per mouse-wheel notch
 *    (a trackpad settles on the nearest server).
 *  - Unread servers and the one you're in are marked (dots at the bottom, pills on the left); red
 *    badges show mentions.
 *
 * Turn GuildCoverflow off while using this one (the dock hides the normal server column anyway).
 *
 * Put this folder in Equicord's src/userplugins, rebuild, and enable "GuildDock".
 */

import { definePluginSettings } from "@api/Settings";
import definePlugin, { makeRange, OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import { GuildReadStateStore, GuildStore, IconUtils, NavigationRouter, SelectedChannelStore, SelectedGuildStore, SortedGuildStore, UserSettingsActionCreators } from "@webpack/common";

import managedStyle from "./styles.css?managed";

const settings = definePluginSettings({
    position: {
        type: OptionType.SELECT,
        description: "Where the dock sits",
        options: [
            { label: "Bottom of the screen", value: "bottom", default: true },
            { label: "Left side (in place of the server column)", value: "left" },
        ],
        onChange: () => restart(),
    },
    hideColumn: {
        type: OptionType.BOOLEAN,
        description: "Hide Discord's normal server column while the dock is on",
        default: true,
        onChange: () => applyPageStyle(),
    },
    autoHide: {
        type: OptionType.BOOLEAN,
        description: "Hide the dock until the mouse touches that edge of the screen. Off: Discord is made a little smaller to make room for it",
        default: false,
        onChange: () => restart(),
    },
    iconSize: {
        type: OptionType.SLIDER,
        description: "Icon size (px)",
        markers: makeRange(36, 56, 4),
        stickToMarkers: true,
        default: 44,
        onChange: () => restart(),
    },
    magnify: {
        type: OptionType.SLIDER,
        description: "Magnification (how big the server under the mouse gets)",
        markers: [1, 1.25, 1.5, 1.75, 2, 2.25],
        stickToMarkers: false,
        default: 1.75,
        onChange: () => restart(),
    },
    reach: {
        type: OptionType.SLIDER,
        description: "How far the magnification spreads to the neighbours (px)",
        markers: makeRange(40, 160, 20),
        stickToMarkers: false,
        default: 80,
        onChange: () => restart(),
    },
    follow: {
        type: OptionType.SLIDER,
        description: "How closely the magnification follows the mouse (1 = loose and floaty, 5 = tight)",
        markers: makeRange(1, 5, 1),
        stickToMarkers: true,
        default: 4,
    },
    maxWidth: {
        type: OptionType.SLIDER,
        description: "Longest the dock gets (% of the window's width, or height on the left). With more servers than that, scroll over it",
        markers: makeRange(40, 95, 5),
        stickToMarkers: true,
        default: 85,
        onChange: () => relayout(true),
    },
    names: {
        type: OptionType.BOOLEAN,
        description: "Show the name of the server under the mouse",
        default: true,
    },
    dots: {
        type: OptionType.BOOLEAN,
        description: "Dots under unread servers and the one you're in, and red mention badges",
        default: true,
        onChange: () => updateStates(),
    },
});

/* ------------------------------------------------------------------ */

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const SEP_W = 14;          // width of a divider
const GAP = 6;             // space between icons
const PAD_X = 10;          // shelf padding left/right
const PAD_Y = 9;           // shelf padding top/bottom (the dots sit in the bottom one)
const LIFT = 8;            // shelf's distance from the bottom of the screen
const U = 3.2;             // the effect runs out 3.2 "reaches" from the mouse
const LEVELS = 16;         // magnification strength steps (for growing/shrinking in place)
const SEG = 1000, SPAN = 0.97;
const DUR = LEVELS * SEG;
const GLIDE_MS = 320;
const EASING = "cubic-bezier(0.2, 0.75, 0.25, 1)";

type Kind = "home" | "guild" | "folder" | "sep";
interface Entry {
    key: string;
    kind: Kind;
    id: string;
    folder?: number;           // the folder a server sits in
    pinned?: boolean;          // the DM button and its divider: stay put while the servers scroll
    w: number;                 // slot width
    v: number;                 // its centre in the magnification's own measure (dividers take no room there)
    el: HTMLElement;           // the slot: placed along the dock
    inner: HTMLElement;        // what gets magnified (or, for a divider, nudged aside)
    dot?: HTMLElement;
    badge?: HTMLElement;
    a?: Animation;             // inner's magnification (paused, scrubbed)
    da?: Animation;            // dot's sideways nudge (paused, scrubbed)
    t: number;                 // inner's last time
    dt: number;
    base?: Animation;
    g: { from: number; to: number; start: number; dur: number; };
    sig?: string;              // what's drawn in the icon (to redraw only when it changes)
    state?: string;
    mentions?: number;
}

let root: HTMLDivElement | null = null;
let shelf: HTMLDivElement, win: HTMLDivElement, scroller: HTMLDivElement, track: HTMLDivElement, label: HTMLDivElement;
let capL: HTMLDivElement, capR: HTMLDivElement, mid: HTMLDivElement;
let capLA: Animation | null = null, capRA: Animation | null = null;
let capLT = -1, capRT = -1;
let entries: Entry[] = [];
const byKey = new Map<string, Entry>();
const leaving = new Set<Entry>();
const openFolders = new Set<number>();
let raf = 0, lastT = 0, rebuildQueued = false, statesQueued = false;

// Which way the dock runs: along the bottom (x) or down the left side (y). Everything below is written
// "along" the dock and "across" it; these turn that into screen directions.
let V = false;
const along = (v: number) => (V ? `translateY(${v.toFixed(2)}px)` : `translateX(${v.toFixed(2)}px)`);

// geometry (px), from the settings and the window size
let S = 44, MAG = 1.75, SMAX = 77, W = 80, P = 50, A = 0;
let PIN = 0, EXT = 0; // where the scrolling part starts (after the DM button and divider); how far it reaches past its ends
let vw = 0, vh = 0, contentW = 0, winW = 0, shelfW = 0, shelfH = 0, overflow = false;

// live state
let hover = false, mouseX = 0, lastClientX = 0, cx = NaN, amp = 0; // mouseX / lastClientX: along the dock
let scroll = 0, scrollTarget = 0;
let shown = true, hideTimer = 0, rootAnim: Animation | null = null;
let labelFor: Entry | null = null, labelOn = false;
let trackTx = "", labelTx = ""; // last written (the browser reformats what it gives back, so compare with these)
let framesCache: { inner?: Keyframe[]; push?: Keyframe[]; capL?: Keyframe[]; capR?: Keyframe[]; } = {};

/* ---------------- the effect ---------------- */

// The magnification depends on two things: how far a server is from the mouse (u, in "reaches") and how
// strong it is right now (0 = off, 1 = full; it eases in and out as the mouse enters and leaves). Each
// is baked into one paused animation per server, laid out as LEVELS stretches of time (one per strength),
// each running u from -U to U. Moving the mouse only sets each animation's time: no style changes, and
// the browser hands the result to the graphics card.
function timeFor(u: number, a: number) {
    const k = Math.round(clamp(a, 0, 1) * (LEVELS - 1));
    if (k === 0) return 0; // off: the same for every u
    return k * SEG + (SPAN * SEG * (clamp(u, -U, U) + U)) / (2 * U);
}

function bake(fn: (u: number, a: number) => Keyframe): Keyframe[] {
    const frames: Keyframe[] = [];
    const N = 40;
    for (let k = 0; k < LEVELS; k++) {
        const a = k / (LEVELS - 1);
        for (let j = 0; j <= N; j++) {
            const u = -U + (2 * U * j) / N;
            frames.push({ ...fn(u, a), offset: (k * SEG + (SPAN * SEG * j) / N) / DUR });
        }
    }
    return frames;
}

function erf(x: number) { // Abramowitz-Stegun 7.1.26
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return x < 0 ? -y : y;
}
const scaleAt = (u: number, a: number) => 1 + a * (MAG - 1) * Math.exp(-u * u);
const pushAt = (u: number, a: number) => a * A * erf(u);

const innerFrames = () => framesCache.inner ??= bake((u, a) =>
    ({ transform: `${along(pushAt(u, a))} scale(${(scaleAt(u, a) / MAG).toFixed(4)})` }));
const pushFrames = () => framesCache.push ??= bake((u, a) => ({ transform: along(pushAt(u, a)) }));
// the shelf's ends follow the first and last icons' outer edges
const capFrames = (side: -1 | 1) => bake((u, a) =>
    ({ transform: along(pushAt(u, a) + side * (S * (scaleAt(u, a) - 1)) / 2) }));

function scrub(el: HTMLElement, frames: Keyframe[]) {
    const a = el.animate(frames, { duration: DUR, fill: "both", easing: "linear" });
    a.pause();
    a.currentTime = 0;
    return a;
}

/* ---------------- what's in the dock ---------------- */

interface Want { key: string; kind: Kind; id: string; folder?: number; }

// Your servers and folders in order, as Discord keeps them.
type Node = { kind: "guild"; id: string; } | { kind: "folder"; id: number; guildIds: string[]; };
function storeTree(): Node[] {
    const out: Node[] = [];
    for (const f of SortedGuildStore.getGuildFolders?.() ?? []) {
        if (f.folderId == null) for (const id of f.guildIds ?? []) out.push({ kind: "guild", id });
        else out.push({ kind: "folder", id: f.folderId, guildIds: [...(f.guildIds ?? [])] });
    }
    return out;
}
// While you're dragging (and until Discord has the new order), the dock shows this order instead.
let previewTree: Node[] | null = null;

function wanted(): Want[] {
    const out: Want[] = [{ key: "home", kind: "home", id: "home" }, { key: "sep:home", kind: "sep", id: "home" }];
    for (const n of previewTree ?? storeTree()) {
        if (n.kind === "guild") {
            if (GuildStore.getGuild(n.id)) out.push({ key: `g:${n.id}`, kind: "guild", id: n.id });
            continue;
        }
        const ids = n.guildIds.filter(id => GuildStore.getGuild(id));
        if (!ids.length) continue;
        out.push({ key: `f:${n.id}`, kind: "folder", id: String(n.id) });
        if (!openFolders.has(n.id)) continue;
        for (const id of ids) out.push({ key: `g:${id}`, kind: "guild", id, folder: n.id });
        out.push({ key: `sep:${n.id}`, kind: "sep", id: String(n.id) });
    }
    return out;
}

const folderInfo = (id: number) => (SortedGuildStore.getGuildFolders?.() ?? []).find(f => f.folderId === id);
const colorOf = (c?: number | null) => (c == null ? "" : `#${c.toString(16).padStart(6, "0")}`);

function iconURL(id: string, size = 128) {
    const g = GuildStore.getGuild(id);
    if (!g?.icon) return "";
    try { return IconUtils.getGuildIconURL({ id, icon: g.icon, size, canAnimate: false }) ?? ""; } catch { return ""; }
}
function acronym(name: string) {
    return name.replace(/'s /g, " ").replace(/\w+/g, w => w[0]).replace(/\s/g, "").slice(0, 4);
}
function nameOf(e: Entry) {
    if (e.kind === "home") return "Direct Messages";
    if (e.kind === "folder") return folderInfo(Number(e.id))?.folderName || "Folder";
    return GuildStore.getGuild(e.id)?.name ?? "";
}

function makeEntry(w: Want): Entry {
    const el = document.createElement("div");
    el.className = `gdock-slot gdock-k-${w.kind}`;
    el.dataset.key = w.key;
    const inner = document.createElement("div");
    inner.className = w.kind === "sep" ? "gdock-line" : "gdock-inner";
    el.appendChild(inner);
    const pinned = w.key === "home" || w.key === "sep:home";
    const e: Entry = { ...w, pinned, w: w.kind === "sep" ? SEP_W : S, v: 0, el, inner, t: 0, dt: 0, g: { from: 0, to: 0, start: 0, dur: 1 } };
    if (w.kind === "sep") {
        e.a = scrub(inner, pushFrames());
    } else {
        e.a = scrub(inner, innerFrames());
        const dot = document.createElement("span");
        dot.className = "gdock-dot";
        el.appendChild(dot);
        e.dot = dot;
        e.da = scrub(dot, pushFrames());
    }
    drawIcon(e);
    (pinned ? win : track).appendChild(el);
    return e;
}

// What's inside an icon: the server's picture (or its initials), a folder's little 2x2 preview (or an
// open-folder sign when it's open), or the DM button.
function drawIcon(e: Entry) {
    if (e.kind === "sep") return;
    let sig = "";
    if (e.kind === "guild") sig = `${iconURL(e.id)}|${GuildStore.getGuild(e.id)?.name ?? ""}`;
    else if (e.kind === "folder") {
        const f = folderInfo(Number(e.id));
        sig = `${openFolders.has(Number(e.id))}|${f?.folderColor}|${(f?.guildIds ?? []).slice(0, 4).map(id => iconURL(id, 64) || id).join(",")}`;
    } else sig = "home";
    if (sig === e.sig) return;
    e.sig = sig;
    const keep = e.badge;
    e.inner.textContent = "";
    if (e.kind === "home") {
        const h = document.createElement("div");
        h.className = "gdock-homebg";
        const glyph = document.createElement("div");
        glyph.className = "gdock-homeglyph";
        h.appendChild(glyph);
        e.inner.appendChild(h);
    } else if (e.kind === "guild") {
        const url = iconURL(e.id);
        if (url) {
            const img = document.createElement("img");
            img.className = "gdock-img";
            img.src = url;
            img.draggable = false;
            img.decoding = "async";
            e.inner.appendChild(img);
        } else {
            const d = document.createElement("div");
            d.className = "gdock-acr";
            const txt = acronym(GuildStore.getGuild(e.id)?.name ?? "?");
            d.textContent = txt;
            d.style.fontSize = `${Math.round(SMAX * (txt.length > 2 ? 0.26 : 0.34))}px`;
            e.inner.appendChild(d);
        }
    } else {
        const f = folderInfo(Number(e.id));
        const open = openFolders.has(Number(e.id));
        const box = document.createElement("div");
        box.className = open ? "gdock-folder-open" : "gdock-folder";
        const c = colorOf(f?.folderColor);
        if (c) box.style.setProperty("--gdock-fc", c);
        if (open) {
            box.innerHTML = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 6.5A2.5 2.5 0 0 1 5.5 4h3.6c.6 0 1.2.24 1.6.66L12 6h6.5A2.5 2.5 0 0 1 21 8.5V17.5A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5z"/></svg>';
        } else {
            for (const id of (f?.guildIds ?? []).slice(0, 4)) {
                const url = iconURL(id, 64);
                const m = document.createElement(url ? "img" : "div");
                m.className = "gdock-mini";
                if (url) { (m as HTMLImageElement).src = url; (m as HTMLImageElement).draggable = false; }
                else m.textContent = acronym(GuildStore.getGuild(id)?.name ?? "?").slice(0, 2);
                box.appendChild(m);
            }
        }
        e.inner.appendChild(box);
    }
    if (keep) e.inner.appendChild(keep);
}

// Re-reads the servers and folders. Whatever stays keeps its element; new ones slide out of their
// folder (or fade in), removed ones slide into it and fade out.
function rebuild(first = false) {
    rebuildQueued = false;
    if (!root) return;
    const want = wanted();
    const seen = new Set<string>();
    const next: Entry[] = [];
    const created = new Set<Entry>();
    for (const w of want) {
        seen.add(w.key);
        let e = byKey.get(w.key);
        if (!e) {
            e = makeEntry(w);
            byKey.set(w.key, e);
            created.add(e);
        } else {
            e.folder = w.folder;
            drawIcon(e);
        }
        next.push(e);
    }
    const now = performance.now();
    for (const [key, e] of byKey) {
        if (seen.has(key) || (drag?.active && e === drag.e)) continue; // (the dragged one stays while held)
        byKey.delete(key);
        // slide into its folder (if that's still there) and fade out
        const host = e.folder != null ? byKey.get(`f:${e.folder}`) : undefined;
        const from = visualX(e, now), to = host ? visualX(host, now) + (host.w - e.w) / 2 : from;
        e.base?.cancel();
        const a = e.el.animate([{ transform: along(from), opacity: 1 }, { transform: along(to), opacity: 0 }],
            { duration: GLIDE_MS * 0.8, easing: EASING, fill: "forwards" });
        e.el.style.pointerEvents = "none";
        leaving.add(e);
        a.onfinish = () => { e.el.remove(); leaving.delete(e); };
        if (labelFor === e) labelFor = null;
    }
    entries = next;

    // places along the dock
    let x = 0;
    const places = new Map<Entry, number>();
    for (const e of entries) { places.set(e, x); x += e.w + GAP; }
    contentW = Math.max(0, x - GAP);
    // The magnification measures distance as if dividers weren't there, so the icons either side of one
    // spread like any two neighbours (otherwise the space around a divider opens up more than between icons)
    let vx = 0;
    for (const e of entries) {
        if (e.kind === "sep") { e.v = vx - GAP / 2; continue; } // halfway between its neighbours
        e.v = vx + e.w / 2;
        vx += e.w + GAP;
    }
    for (const e of entries) {
        const to = places.get(e)!;
        if (drag?.active && e === drag.e) continue; // follows the mouse
        if (created.has(e) && !first) {
            // new: out of its folder, or just fade in where it belongs
            const host = e.folder != null ? entries.find(h => h.key === `f:${e.folder}`) : undefined;
            const from = host ? (places.get(host)! + (host.w - e.w) / 2) : to;
            glide(e, from, to, now, true);
        } else if (created.has(e)) {
            glide(e, to, to, now, false);
        } else if (Math.abs(e.g.to - to) > 0.25) {
            glide(e, visualX(e, now), to, now, false);
        }
    }
    relayout(false);
    updateStates();
    kick();
}

function queueRebuild() {
    if (rebuildQueued) return;
    rebuildQueued = true;
    requestAnimationFrame(() => rebuild());
}

const ease = bezier(0.2, 0.75, 0.25, 1);
function bezier(x1: number, y1: number, x2: number, y2: number) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const fx = (t: number) => ((ax * t + bx) * t + cx) * t;
    const fy = (t: number) => ((ay * t + by) * t + cy) * t;
    const dfx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
    return (x: number) => {
        if (x <= 0) return 0;
        if (x >= 1) return 1;
        let t = x;
        for (let i = 0; i < 6; i++) {
            const e = fx(t) - x, d = dfx(t);
            if (Math.abs(e) < 1e-5 || Math.abs(d) < 1e-6) break;
            t -= e / d;
        }
        return fy(clamp(t, 0, 1));
    };
}

// The slot's place along the dock, right now (part-way through a glide, or at rest).
function visualX(e: Entry, now: number) {
    const g = e.g;
    return g.from + (g.to - g.from) * ease(clamp((now - g.start) / g.dur, 0, 1));
}

function glide(e: Entry, from: number, to: number, now: number, fadeIn: boolean) {
    const moving = Math.abs(from - to) > 0.25 || fadeIn;
    const dur = moving ? GLIDE_MS : 1;
    const a = e.el.animate([
        { transform: along(from), opacity: fadeIn ? 0 : 1 },
        { transform: along(to), opacity: 1 },
    ], { duration: dur, easing: EASING, fill: "forwards" });
    e.base?.cancel();
    e.base = a;
    e.g = { from, to, start: now, dur };
}

/* ---------------- size and place of the shelf ---------------- */

// The shelf glides to its new size when servers come and go (a folder opening or closing).
let shelfG = { fromL: 0, toL: 0, fromW: 0, toW: 0, start: 0, dur: 1 };
let shelfAnim: Animation | null = null;
const shelfK = (now: number) => ease(clamp((now - shelfG.start) / shelfG.dur, 0, 1));
const shelfLeftAt = (now: number) => shelfG.fromL + (shelfG.toL - shelfG.fromL) * shelfK(now);
const shelfWidthAt = (now: number) => shelfG.fromW + (shelfG.toW - shelfG.fromW) * shelfK(now);
const winLeftAt = (now: number) => shelfLeftAt(now) + PAD_X;

function relayout(full: boolean, instant = false) {
    if (!root) return;
    // while dragging, the shelf keeps its size and place (so it doesn't shift under the mouse as the
    // preview gains or loses a slot); it settles when you let go
    if (drag?.active && !full) { kick(); return; }
    if (full || !vw) { vw = window.innerWidth; vh = window.innerHeight; instant = true; }
    const room = V ? vh : vw; // the screen's length along the dock
    const maxW = Math.max(S * 3, (room * settings.store.maxWidth) / 100 - 2 * PAD_X);
    overflow = contentW > maxW;
    winW = overflow ? maxW : contentW;
    shelfW = winW + 2 * PAD_X;
    const toL = (room - shelfW) / 2;
    if (Math.abs(toL - shelfG.toL) > 0.25 || Math.abs(shelfW - shelfG.toW) > 0.25 || !shelfAnim) {
        const now = performance.now();
        const fromL = instant ? toL : shelfLeftAt(now), fromW = instant ? shelfW : shelfWidthAt(now);
        const dur = instant ? 1 : GLIDE_MS;
        const size = V ? "height" : "width";
        const a = shelf.animate([
            { transform: along(fromL), [size]: `${fromW.toFixed(1)}px` },
            { transform: along(toL), [size]: `${shelfW.toFixed(1)}px` },
        ], { duration: dur, easing: EASING, fill: "forwards" });
        shelfAnim?.cancel();
        shelfAnim = a;
        shelfG = { fromL, toL, fromW, toW: shelfW, start: now, dur };
    }
    win.classList.toggle("gdock-overflow", overflow);
    scrollTarget = overflow ? nearestStop(clamp(scrollTarget, 0, contentW - winW)) : 0;
    if (!overflow) scroll = 0;
    kick();
}
// each end of the shelf: wide enough that, pushed out as far as it goes, it still overlaps the middle
const capWidth = () => A + S * (MAG - 1) / 2 + 24;

/* ---------------- dots and badges ---------------- */

function updateStates() {
    statesQueued = false;
    const on = settings.store.dots;
    const current = SelectedGuildStore.getGuildId();
    const unread = (id: string) => { try { return GuildReadStateStore.hasUnread(id); } catch { return false; } };
    const mentions = (id: string) => { try { return GuildReadStateStore.getMentionCount(id) ?? 0; } catch { return 0; } };
    for (const e of entries) {
        if (e.kind === "sep") continue;
        let state = "", count = 0;
        if (e.kind === "home") state = current ? "" : "selected";
        else if (e.kind === "guild") { state = e.id === current ? "selected" : unread(e.id) ? "unread" : ""; count = mentions(e.id); }
        else {
            const f = folderInfo(Number(e.id));
            const ids = f?.guildIds ?? [];
            if (!openFolders.has(Number(e.id))) {
                state = ids.includes(current ?? "") ? "selected" : ids.some(unread) ? "unread" : "";
                count = ids.reduce((n, id) => n + mentions(id), 0);
            }
        }
        if (!on) { state = ""; count = 0; }
        if (e.state !== state) { e.state = state; if (state) e.el.dataset.state = state; else delete e.el.dataset.state; }
        if (e.mentions !== count) {
            e.mentions = count;
            if (count) {
                if (!e.badge) { e.badge = document.createElement("span"); e.badge.className = "gdock-badge"; e.inner.appendChild(e.badge); }
                e.badge.textContent = count > 99 ? "99+" : String(count);
            } else { e.badge?.remove(); e.badge = undefined; }
        }
    }
}
function queueStates() {
    if (statesQueued) return;
    statesQueued = true;
    requestAnimationFrame(updateStates);
}

function onSelect() {
    queueStates();
    // keep the server you're in on screen
    const id = SelectedGuildStore.getGuildId();
    let e = entries.find(x => (id ? x.kind === "guild" && x.id === id : x.kind === "home"));
    if (!e && id) {
        const f = (SortedGuildStore.getGuildFolders?.() ?? []).find(x => x.folderId != null && x.guildIds?.includes(id));
        if (f) e = byKey.get(`f:${f.folderId}`);
    }
    if (e) reveal(e);
}

function reveal(e: Entry) {
    if (!overflow || e.pinned) return;
    const x = e.g.to, margin = P * 1.5;
    if (x - scrollTarget < PIN + margin) scrollTarget = x - PIN - margin;
    else if (x + e.w - scrollTarget > winW - margin) scrollTarget = x + e.w - winW + margin;
    scrollTarget = nearestStop(clamp(scrollTarget, 0, contentW - winW));
    kick();
}

/* ---------------- input ---------------- */

// Is the mouse over the dock? (Includes the magnified icons sticking up above the shelf.)
function inZone(x: number, y: number) {
    if (!shown) return false;
    const reachUp = hover ? S * (MAG - 1) * amp + 12 : 0;
    const across = V ? x : vh - y; // how far from the screen's edge
    const pos = V ? y : x;         // where along the dock
    const side = hover ? A + 16 : 0;
    const l = shelfLeftAt(performance.now());
    return across >= 0 && across <= LIFT + shelfH + reachUp && pos >= l - side && pos <= l + shelfWidthAt(performance.now()) + side;
}

function onPointerMove(e: PointerEvent) {
    if (!root) return;
    if (!vh) relayout(true);
    lastClientX = V ? e.clientY : e.clientX;
    if (settings.store.autoHide && !shown && (V ? e.clientX <= 2 : e.clientY >= vh - 3)) setShown(true);
    const over = inZone(e.clientX, e.clientY);
    if (settings.store.autoHide) {
        if (shown) {
            clearTimeout(hideTimer);
            if (!over) hideTimer = window.setTimeout(() => setShown(false), 500);
        }
    }
    if (drag && e.pointerId === drag.pid && !drag.active) {
        const across = V ? e.clientX : e.clientY;
        if (Math.abs(lastClientX - drag.start) > 6 || Math.abs(across - drag.startAcross) > 6) startDrag();
    }
    if (drag?.active) drag.across = V ? e.clientX : vh - e.clientY;
    if (over || drag?.active) {
        const was = hover;
        hover = true;
        mouseX = lastClientX - winLeftAt(performance.now());
        if (!was && amp < 0.05) cx = toVirtual(mouseX, performance.now()); // grow in at the mouse
        kick();
    } else if (hover) {
        hover = false;
        kick();
    }
}

function onPointerOut(e: PointerEvent) {
    if (e.relatedTarget) return; // still inside the window
    if (hover) { hover = false; kick(); }
    if (settings.store.autoHide) { clearTimeout(hideTimer); hideTimer = window.setTimeout(() => setShown(false), 500); }
}

// Where the scrolling can come to rest: with each server in turn at the top (left) of the scrolling part,
// right under the divider, plus the very end. So at rest the spacing under the divider is always the same.
function stops() {
    const max = Math.max(0, contentW - winW);
    const firstX = entries.find(e => !e.pinned)?.g.to ?? 0;
    const out = [0];
    for (const e of entries) {
        if (e.pinned || e.kind === "sep") continue;
        const s = e.g.to - firstX;
        if (s > 0.5 && s < max - 0.5) out.push(s);
    }
    if (max > 0.5) out.push(max);
    return out;
}
function nearestStop(v: number) {
    let best = 0, bd = Infinity;
    for (const s of stops()) { const d = Math.abs(s - v); if (d < bd) { bd = d; best = s; } }
    return best;
}

let snapTimer = 0;
function onWheel(e: WheelEvent) {
    if (!overflow || e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!d) return;
    const notch = e.deltaMode !== 0 || (Math.abs(d) >= 50 && Number.isInteger(d));
    if (notch) {
        // mouse wheel: one server per notch (fast spins stack up)
        const st = stops();
        let i = 0;
        for (let k = 1; k < st.length; k++) if (Math.abs(st[k] - scrollTarget) < Math.abs(st[i] - scrollTarget)) i = k;
        i = clamp(i + Math.sign(d) * Math.max(1, Math.round(Math.abs(d) / 100)), 0, st.length - 1);
        scrollTarget = st[i];
    } else {
        // trackpad: follow the fingers, then settle on the nearest server
        scrollTarget = clamp(scrollTarget + d, 0, contentW - winW);
        clearTimeout(snapTimer);
        snapTimer = window.setTimeout(() => { scrollTarget = nearestStop(scrollTarget); kick(); }, 140);
    }
    kick();
}

const entryOf = (t: EventTarget | null) => {
    const el = t instanceof Element ? t.closest<HTMLElement>(".gdock-slot") : null;
    return el ? byKey.get(el.dataset.key!) : undefined;
};

function onClick(ev: MouseEvent) {
    if (suppressClick) { suppressClick = false; ev.preventDefault(); return; } // the end of a drag
    const e = entryOf(ev.target);
    if (!e || ev.button !== 0) return;
    ev.preventDefault();
    if (e.kind === "folder") {
        const id = Number(e.id);
        const opening = !openFolders.has(id);
        if (opening) openFolders.add(id); else openFolders.delete(id);
        rebuild();
        if (opening) { // bring its servers into view
            const kids = entries.filter(x => x.folder === id);
            if (kids.length) { reveal(kids[kids.length - 1]); reveal(e); }
        }
        return;
    }
    if (e.kind === "home") open(null);
    else if (e.kind === "guild") open(e.id);
}

/* ---------------- moving servers by dragging ---------------- */

interface Drag {
    e: Entry;
    pid: number;
    start: number;        // where the press was, along the dock (screen px)
    startAcross: number;
    across: number;       // how far from the screen's edge the mouse is now
    active: boolean;      // moved far enough to be a drag (not a click)
    src: Node[];          // the order when it started
    spot: string;         // where it would land (to redo the preview only when that changes)
}
let drag: Drag | null = null;
let suppressClick = false, pendingTimer = 0;
const UserSettingsDelay = findByPropsLazy("INFREQUENT_USER_ACTION");

function onPointerDown(ev: PointerEvent) {
    if (ev.button !== 0 || !root || drag) return;
    const e = entryOf(ev.target);
    if (!e || e.pinned || e.kind === "sep" || leaving.has(e)) return;
    const along = V ? ev.clientY : ev.clientX, across = V ? ev.clientX : ev.clientY;
    drag = { e, pid: ev.pointerId, start: along, startAcross: across, across: 0, active: false, src: storeTree(), spot: "" };
}

function startDrag() {
    if (!drag || !root) return;
    const { e } = drag;
    drag.active = true;
    clearTimeout(snapTimer);
    // a folder travels closed
    if (e.kind === "folder" && openFolders.delete(Number(e.id))) rebuild();
    try { e.inner.setPointerCapture(drag.pid); } catch { }
    // lift it out of the scrolling part (so its fades and cut-offs don't apply to it) into the window
    const now = performance.now();
    const x = visualX(e, now) - scroll;
    e.base?.cancel();
    e.base = undefined;
    win.appendChild(e.el);
    e.el.style.transform = along(x);
    e.g = { from: x, to: x, start: 0, dur: 1 };
    e.el.classList.add("gdock-dragging");
    root.classList.add("gdock-dragmode");
    document.addEventListener("keydown", onDragKey, true);
    kick();
}

// Where the dragged one would land if dropped now, from the mouse's place along the dock: as a spot
// in the order of everything else (and, for a server over the middle of a closed folder, into it).
function dropTree(): { tree: Node[]; spot: string; } {
    const d = drag!;
    const moving = d.e;
    const rest = entries.filter(x => x !== moving && !x.pinned);
    // The spot is the gap nearest the mouse, counting places as they'd be without the dragged one (so
    // they don't move as the preview shuffles): past an item's end (and half the gap after it) is after it.
    let x = S + GAP + SEP_W + GAP;
    let k = 0, combine: number | null = null;
    for (const r of rest) {
        // a server held over the middle of a closed folder goes into it (measured where the folder sits
        // while it's being dropped into, so it slides under the icon and stays there)
        if (moving.kind === "guild" && r.kind === "folder" && !openFolders.has(Number(r.id)) && Math.abs(mouseX - (x + r.w / 2 - scroll)) < S * 0.3) combine = Number(r.id);
        if (x + r.w + GAP / 2 - scroll < mouseX) k++;
        x += r.w + GAP;
    }
    const tree: Node[] = d.src.map(n => (n.kind === "folder" ? { ...n, guildIds: [...n.guildIds] } : { ...n }));
    // take it out of where it was
    if (moving.kind === "guild") {
        for (let i = 0; i < tree.length; i++) {
            const n = tree[i];
            if (n.kind === "guild" && n.id === moving.id) { tree.splice(i, 1); break; }
            if (n.kind === "folder" && n.guildIds.includes(moving.id)) { n.guildIds.splice(n.guildIds.indexOf(moving.id), 1); break; }
        }
    } else {
        const i = tree.findIndex(n => n.kind === "folder" && String(n.id) === moving.id);
        if (i >= 0) tree.splice(i, 1);
    }
    const node: Node = moving.kind === "guild" ? { kind: "guild", id: moving.id } : d.src.find(n => n.kind === "folder" && String(n.id) === moving.id)!;
    const folderNode = (id: number) => tree.find(n => n.kind === "folder" && n.id === id) as Extract<Node, { kind: "folder"; }> | undefined;
    const topIndex = (r: Entry) => tree.findIndex(n => (r.kind === "folder" ? n.kind === "folder" && String(n.id) === r.id
        : r.kind === "sep" ? n.kind === "folder" && String(n.id) === r.id
            : r.folder != null ? n.kind === "folder" && n.id === r.folder : n.kind === "guild" && n.id === r.id));
    if (combine != null && moving.kind === "guild") {
        folderNode(combine)?.guildIds.push(moving.id);
        return { tree, spot: `c${combine}` };
    }
    const prev = rest[k - 1], next = rest[k];
    if (moving.kind === "guild") {
        // into an open folder: between its servers, right after its icon, or just before its divider
        let into: { f: number; at: number; } | null = null;
        if (next?.kind === "guild" && next.folder != null) {
            const f = folderNode(next.folder);
            if (f) into = { f: next.folder, at: f.guildIds.indexOf(next.id) };
        } else if (next?.kind === "sep") {
            const f = folderNode(Number(next.id));
            if (f) into = { f: f.id, at: f.guildIds.length };
        } else if (prev?.kind === "folder" && openFolders.has(Number(prev.id))) {
            into = { f: Number(prev.id), at: 0 };
        }
        if (into) {
            folderNode(into.f)!.guildIds.splice(Math.max(0, into.at), 0, moving.id);
            return { tree, spot: `f${into.f}:${into.at}` };
        }
    }
    // in the main row: before the next thing's place there (inside an open folder: after that folder)
    let at = tree.length;
    if (next) {
        const t = topIndex(next);
        at = t < 0 ? tree.length : (next.kind === "guild" && next.folder != null) || next.kind === "sep" ? t + 1 : t;
    }
    tree.splice(at, 0, node);
    return { tree, spot: `r${at}` };
}

function updateDrop() {
    if (!drag?.active) return;
    const { tree, spot } = dropTree();
    if (spot === drag.spot) return;
    drag.spot = spot;
    previewTree = tree;
    rebuild();
}

function onPointerUp(ev: PointerEvent) {
    if (!drag || ev.pointerId !== drag.pid) return;
    if (!drag.active) { drag = null; return; } // a click
    // let go far from the dock: cancel
    finishDrag(drag.across <= LIFT + shelfH + S * (MAG - 1) + 120);
}
const onPointerCancel = (ev: PointerEvent) => { if (drag && ev.pointerId === drag.pid) { if (drag.active) finishDrag(false); else drag = null; } };
function onDragKey(ev: KeyboardEvent) {
    if (ev.key === "Escape" && drag?.active) { ev.stopPropagation(); ev.preventDefault(); finishDrag(false); }
}

function finishDrag(commit: boolean) {
    const d = drag;
    if (!d || !root) return;
    drag = null;
    document.removeEventListener("keydown", onDragKey, true);
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    const { e } = d;
    e.el.classList.remove("gdock-dragging");
    root.classList.remove("gdock-dragmode");
    // back into the scrolling part, from where it is now
    const x = e.g.to + scroll;
    track.appendChild(e.el);
    e.el.style.removeProperty("transform");
    glide(e, x, x, performance.now(), false);
    const changed = commit && previewTree && JSON.stringify(previewTree) !== JSON.stringify(d.src);
    if (changed && saveOrder(previewTree!)) {
        // keep showing the new order until Discord's list catches up
        clearTimeout(pendingTimer);
        pendingTimer = window.setTimeout(() => { previewTree = null; rebuild(); }, 4000);
    } else {
        previewTree = null;
    }
    rebuild();
    if (overflow) { scrollTarget = nearestStop(scrollTarget); kick(); }
}

// Saves the order to your Discord settings (where Discord keeps it, synced to your other devices), the
// same as moving servers in Discord's own list. Only reorders what's there: it won't save anything
// that would leave out a server you have.
function saveOrder(tree: Node[]) {
    try {
        const delay = UserSettingsDelay?.INFREQUENT_USER_ACTION;
        UserSettingsActionCreators.PreloadedUserSettingsActionCreators.updateAsync("guildFolders", (s: any) => {
            const folders: any[] = s.folders ?? [];
            const sample = folders.find(f => f.guildIds?.length)?.guildIds[0];
            const asId = (id: string) => (typeof sample === "bigint" ? BigInt(id) : id);
            const byFolder = new Map<string, any>(), byGuild = new Map<string, any>();
            for (const f of folders) {
                const fid = f.id?.value;
                if (fid != null) byFolder.set(String(fid), f);
                else if (f.guildIds?.length === 1) byGuild.set(String(f.guildIds[0]), f);
            }
            const template = folders.find(f => f.id?.value == null);
            const out: any[] = [];
            for (const n of tree) {
                if (n.kind === "guild") {
                    const f = byGuild.get(n.id) ?? (template ? { ...template } : {});
                    f.guildIds = [asId(n.id)];
                    out.push(f);
                } else {
                    const f = byFolder.get(String(n.id));
                    if (!f) return false; // a folder Discord doesn't know: leave everything as it was
                    f.guildIds = n.guildIds.map(asId);
                    if (f.guildIds.length) out.push(f);
                }
            }
            const after = new Set(out.flatMap(f => f.guildIds.map(String)));
            for (const f of folders) for (const g of f.guildIds ?? []) if (!after.has(String(g))) return false;
            s.folders = out;
        }, delay);
        return true;
    } catch (err) {
        console.error("[GuildDock] couldn't save the new server order", err);
        return false;
    }
}

// Opens a server like clicking its icon in Discord's column (back to the channel you were last in).
// If that icon isn't there (it's in a closed folder, or GuildCoverflow is handling the column's
// clicks), it goes there directly instead.
function open(id: string | null) {
    const node = document.querySelector<HTMLElement>(`[data-list-item-id="guildsnav___${id ?? "home"}"]`);
    const coverflow = !!document.querySelector(".gcf-active");
    if (node && !coverflow) { node.click(); return; }
    if (id) NavigationRouter.transitionToGuild(id, SelectedChannelStore.getMostRecentSelectedTextChannelId(id));
    else NavigationRouter.transitionTo("/channels/@me");
}

function onContextMenu(ev: MouseEvent) {
    const e = entryOf(ev.target);
    if (!e || e.kind === "sep") return;
    const node = document.querySelector<HTMLElement>(`[data-list-item-id="guildsnav___${e.kind === "folder" ? e.id : e.id}"]`);
    if (!node) return;
    ev.preventDefault();
    ev.stopPropagation();
    node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY, button: 2, buttons: 2, view: window }));
}

function setShown(v: boolean) {
    if (shown === v || !root) return;
    shown = v;
    if (!v) hover = false;
    const off = V ? `translateX(${-(shelfH + LIFT + 12)}px)` : `translateY(${shelfH + LIFT + 12}px)`;
    const from = rootAnim ? getComputedStyle(root).transform : v ? off : "none";
    rootAnim?.cancel();
    rootAnim = root.animate([{ transform: from === "none" ? "translate(0px, 0px)" : from }, { transform: v ? "translate(0px, 0px)" : off }],
        { duration: 260, easing: EASING, fill: "forwards" });
    kick();
}

/* ---------------- fading the scrolling part's ends ---------------- */

// f / g: how much the start / end of the scrolling part is faded out (0 = not at all, 1 = fully), by how
// far there is to scroll that way. Grows and shrinks smoothly with the scroll, so nothing pops in or
// out at the ends. What's fully faded is also cut off, so it can't be clicked.
const FADE = 32;
let fadeKey = "";
// shift: how far the magnification has moved the first server's spot (its start edge); the cut-off line
// at the start moves with it, so that server is never cut while the one before it stays hidden.
function setFade(f: number, g: number, shift = 0) {
    f = Math.round(f * 20) / 20; g = Math.round(g * 20) / 20;
    shift = f ? Math.round(shift * 2) / 2 : 0;
    const key = `${f}|${g}|${shift}`;
    if (key === fadeKey) return;
    fadeKey = key;
    const st = scroller.style;
    if (!f && !g) {
        st.removeProperty("mask-image"); st.removeProperty("-webkit-mask-image"); st.removeProperty("clip-path");
        return;
    }
    const a1 = (1 - f).toFixed(2), a2 = (1 - g).toFixed(2);
    // start: a short soft edge in the gap just before the first server's spot (the scrolling part starts
    // half a gap before that spot: EXT in here), so a server that's scrolled past is gone entirely
    const img = `linear-gradient(${V ? "180deg" : "90deg"}, rgba(0,0,0,${a1}) 0px, rgba(0,0,0,${a1}) ${EXT + shift}px, #000 ${EXT + GAP / 2 - 0.5 + shift}px, `
        + `#000 calc(100% - ${EXT + FADE}px), rgba(0,0,0,${a2}) calc(100% - ${EXT}px), rgba(0,0,0,${a2}) 100%)`;
    st.setProperty("mask-image", img);
    st.setProperty("-webkit-mask-image", img);
    // the start's cut: in the middle of the gap before the first server
    const c1 = f >= 1 ? EXT + shift : 0, c2 = g >= 1 ? EXT : 0;
    st.setProperty("clip-path", V ? `inset(${c1}px 0px ${c2}px 0px)` : `inset(0px ${c2}px 0px ${c1}px)`);
}

/* ---------------- animation ---------------- */

// A slot's centre in the dock's window right now: as laid out (real), and in the magnification's measure.
const realC = (e: Entry, now: number) => visualX(e, now) - (e.pinned ? 0 : scroll) + e.w / 2;
const virtC = (e: Entry) => e.v - (e.pinned ? 0 : scroll);
// The mouse's place in the magnification's measure: in step with the slots you can see.
function toVirtual(x: number, now: number) {
    let pr = NaN, pv = NaN;
    for (const e of entries) {
        if (drag?.active && e === drag.e) continue; // held at the mouse, not in its place
        const r = realC(e, now);
        if (!e.pinned && r < PIN) continue; // scrolled out of view
        const v = virtC(e);
        if (x <= r) return Number.isNaN(pr) ? v - (r - x) : r - pr > 0.01 ? pv + ((v - pv) * (x - pr)) / (r - pr) : v;
        pr = r; pv = v;
    }
    return Number.isNaN(pr) ? x : pv + (x - pr);
}

function kick() {
    if (!raf && root) { lastT = performance.now(); raf = requestAnimationFrame(frame); }
}

function frame(now: number) {
    raf = 0;
    if (!root) return;
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;

    // strength: grows in quickly when the mouse arrives, shrinks back in place when it leaves
    const ampWant = hover ? 1 : 0;
    amp += (ampWant - amp) * (1 - Math.exp(-dt * (hover ? 16 : 11)));
    if (Math.abs(ampWant - amp) < 0.004) amp = ampWant;
    // dragging near either end of a dock that scrolls: slide along
    if (drag?.active && overflow) {
        if (mouseX > winW - 36) scrollTarget = Math.min(contentW - winW, scrollTarget + 420 * dt);
        else if (mouseX < PIN + 36) scrollTarget = Math.max(0, scrollTarget - 420 * dt);
    }
    // sliding along (more servers than fit)
    scroll += (scrollTarget - scroll) * (1 - Math.exp(-dt * 14));
    if (Math.abs(scrollTarget - scroll) < 0.2) scroll = scrollTarget;
    // the magnification's centre eases toward the mouse
    if (hover && now < shelfG.start + shelfG.dur) mouseX = lastClientX - winLeftAt(now); // the shelf is moving under the mouse
    const rate = [0, 7, 11, 16, 24, 36][settings.store.follow] ?? 24;
    const mouseV = toVirtual(mouseX, now);
    if (Number.isNaN(cx)) cx = mouseV;
    if (hover) { cx += (mouseV - cx) * (1 - Math.exp(-dt * rate)); if (Math.abs(mouseV - cx) < 0.15) cx = mouseV; }
    const tx = along(-scroll);
    if (trackTx !== tx) { trackTx = tx; track.style.transform = tx; }
    // where the magnification puts the start edge of the first server's spot (with the same strength
    // steps the icons use), so the cut-off line at the start can follow it
    let startShift = 0;
    if (overflow && scroll > 0 && amp > 0) {
        const aq = Math.round(clamp(amp, 0, 1) * (LEVELS - 1)) / (LEVELS - 1);
        const uc = (S / 2 + P - cx) / W; // the first slot after the DM button, in the magnification's measure
        startShift = pushAt(uc, aq) - (S * (scaleAt(uc, aq) - 1)) / 2;
    }
    setFade(overflow ? clamp(scroll / FADE, 0, 1) : 0, overflow ? clamp((contentW - winW - scroll) / FADE, 0, 1) : 0, startShift);

    let gliding = now < shelfG.start + shelfG.dur;
    let first: Entry | null = null, last: Entry | null = null;
    let near: Entry | null = null, nearD = Infinity;
    for (const e of entries) {
        if (now < e.g.start + e.g.dur) gliding = true;
        if (drag?.active && e === drag.e) continue; // placed below
        const c = realC(e, now); // its centre, in the dock's window
        const u = (virtC(e) - cx) / W;
        const t = timeFor(u, amp);
        if (Math.abs(t - e.t) > 0.3 || (t === 0) !== (e.t === 0)) { e.t = t; e.a!.currentTime = t; }
        if (e.da && Math.abs(t - e.dt) > 0.3) { e.dt = t; e.da.currentTime = t; }
        if (e.kind !== "sep") {
            if (!first) first = e;
            last = e;
            const d = Math.abs(c + pushAt(u, amp) - mouseX); // where it's drawn, to the mouse
            if (d < nearD) { nearD = d; near = e; }
        }
    }

    // the one being dragged: at the mouse (it's in the window, not the scrolling part), full size. (Not
    // always in the list: held over a folder, it's already "in" the folder.)
    if (drag?.active) {
        const e = drag.e;
        const x = clamp(mouseX, PIN + e.w / 2, winW - e.w / 2) - e.w / 2;
        if (Math.abs(x - e.g.to) > 0.1) { e.g = { from: x, to: x, start: 0, dur: 1 }; e.el.style.transform = along(x); }
        const t = timeFor(0, amp);
        if (t !== e.t) { e.t = t; e.a!.currentTime = t; }
        if (e.da && t !== e.dt) { e.dt = t; e.da.currentTime = t; }
    }

    // the shelf's ends stretch with the outermost icons (when scrolled, only at the end you're at)
    if (first && last) {
        const tl = overflow && scroll > 1 && !first.pinned ? 0 : timeFor((virtC(first) - cx) / W, amp);
        // the far end eases in as you reach it (strength scaled by how little there's left to scroll)
        const endK = overflow ? 1 - clamp((contentW - winW - scroll) / FADE, 0, 1) : 1;
        const tr = timeFor((virtC(last) - cx) / W, amp * endK);
        if (Math.abs(tl - capLT) > 0.3) { capLT = tl; capLA!.currentTime = tl; }
        if (Math.abs(tr - capRT) > 0.3) { capRT = tr; capRA!.currentTime = tr; }
    }

    // the name next to the server under the mouse (above it at the bottom, to its right on the left)
    if (drag?.active) updateDrop();
    const wantLabel = !drag?.active && settings.store.names && hover && near && nearD < (near.w + GAP) * 0.5 * scaleAt(0, amp) + A * 0.3 && amp > 0.5;
    if (wantLabel && near) {
        if (labelFor !== near) { labelFor = near; label.textContent = nameOf(near); }
        const c = realC(near, now);
        const u = (virtC(near) - cx) / W;
        const a = winLeftAt(now) + c + pushAt(u, amp);   // along the dock
        const b = LIFT + PAD_Y + S * scaleAt(u, amp) + 10; // out from the screen's edge
        const tr = V ? `translate(${b.toFixed(1)}px, ${a.toFixed(1)}px) translateY(-50%)`
            : `translate(${a.toFixed(1)}px, ${(-b).toFixed(1)}px) translateX(-50%)`;
        if (labelTx !== tr) { labelTx = tr; label.style.transform = tr; }
        if (!labelOn) { labelOn = true; label.classList.add("gdock-show"); }
    } else if (labelOn) { labelOn = false; label.classList.remove("gdock-show"); }

    const busy = amp !== ampWant || (hover && cx !== mouseV) || scroll !== scrollTarget || gliding || !!drag?.active;
    if (busy) raf = requestAnimationFrame(frame);
}

/* ---------------- start / stop ---------------- */

// The page-wide changes (hiding Discord's column, making room at the bottom) live in a style block of
// the plugin's own. Not classes on the page: Discord rewrites those when its window gains or loses focus.
let pageStyle: HTMLStyleElement | null = null;
function applyPageStyle() {
    if (!root) { pageStyle?.remove(); pageStyle = null; return; }
    if (!pageStyle) { pageStyle = document.createElement("style"); pageStyle.id = "gdock-page"; }
    let css = "";
    if (settings.store.hideColumn) css += 'nav[class*="guilds_"] { display: none !important; }\n';
    const space = shelfH + LIFT * 2;
    if (!settings.store.autoHide) css += V
        ? `#app-mount { margin-left: ${space}px !important; width: calc(100% - ${space}px) !important; }\n`
        : `#app-mount { height: calc(100% - ${space}px) !important; }\n`;
    if (pageStyle.textContent !== css) pageStyle.textContent = css;
    if (!pageStyle.isConnected) document.head.appendChild(pageStyle);
    root.classList.toggle("gdock-reserve", !settings.store.autoHide);
}

function create() {
    V = settings.store.position === "left";
    S = settings.store.iconSize;
    MAG = Math.max(1, settings.store.magnify);
    SMAX = Math.round(S * MAG);
    W = settings.store.reach;
    P = S + GAP;
    // how far the neighbours are eased aside, at most: half the extra room the magnified icons need
    A = (S * (MAG - 1) / P) * W * (Math.sqrt(Math.PI) / 2);
    shelfH = S + 2 * PAD_Y;
    framesCache = {};

    root = document.createElement("div");
    root.className = V ? "gdock-root gdock-v" : "gdock-root";
    root.style.setProperty("--gdock-space", `${shelfH + LIFT * 2}px`);
    root.style.setProperty("--gdock-s", `${S}px`);
    root.style.setProperty("--gdock-smax", `${SMAX}px`);
    root.style.setProperty("--gdock-m", String(MAG));
    root.style.setProperty("--gdock-shelf-h", `${shelfH}px`);
    root.style.setProperty("--gdock-pad", `${PAD_Y}px`);
    root.style.setProperty("--gdock-lift", `${LIFT}px`);
    root.style.setProperty("--gdock-reachup", `${Math.ceil(S * (MAG - 1)) + 48}px`);
    root.style.setProperty("--gdock-sep", `${SEP_W}px`);
    root.style.setProperty("--gdock-capw", `${Math.ceil(capWidth())}px`);
    EXT = Math.ceil(A + S * (MAG - 1) / 2 + 12);
    PIN = S + GAP + SEP_W + GAP / 2;
    root.style.setProperty("--gdock-ext", `${EXT}px`);
    root.style.setProperty("--gdock-pin", `${PIN}px`);
    fadeKey = "";

    shelf = document.createElement("div");
    shelf.className = "gdock-shelf";
    const bg = document.createElement("div");
    bg.className = "gdock-bg";
    capL = document.createElement("div"); capL.className = "gdock-cap gdock-cap-l";
    capR = document.createElement("div"); capR.className = "gdock-cap gdock-cap-r";
    mid = document.createElement("div"); mid.className = "gdock-mid";
    bg.append(mid, capL, capR);
    win = document.createElement("div");
    win.className = "gdock-window";
    scroller = document.createElement("div");
    scroller.className = "gdock-scroller";
    track = document.createElement("div");
    track.className = "gdock-track";
    scroller.appendChild(track);
    win.appendChild(scroller);
    shelf.append(bg, win);
    label = document.createElement("div");
    label.className = "gdock-label";
    root.append(shelf, label);
    document.body.appendChild(root);

    entries = [];
    byKey.clear();
    leaving.clear();
    hover = false; amp = 0; cx = NaN; scroll = scrollTarget = 0; labelFor = null; labelOn = false; trackTx = labelTx = "";
    shown = true; rootAnim = null;
    vw = 0;
    shelfAnim = null;
    shelfG = { fromL: 0, toL: 0, fromW: 0, toW: 0, start: 0, dur: 1 };
    rebuild(true);
    capLA = scrub(capL, framesCache.capL = capFrames(-1));
    capRA = scrub(capR, framesCache.capR = capFrames(1));
    capLT = capRT = 0;

    root.addEventListener("click", onClick);
    root.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    root.addEventListener("contextmenu", onContextMenu);
    root.addEventListener("wheel", onWheel, { passive: false });
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerout", onPointerOut, { passive: true });
    window.addEventListener("resize", onResize);
    applyPageStyle();
    if (settings.store.autoHide) { shown = true; setShown(false); }
    onSelect();
}

const onResize = () => { relayout(true); };

function destroy() {
    if (!root) return;
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(hideTimer);
    clearTimeout(snapTimer);
    if (drag?.active) finishDrag(false);
    drag = null;
    previewTree = null;
    clearTimeout(pendingTimer);
    root.removeEventListener("click", onClick);
    root.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("pointercancel", onPointerCancel, true);
    root.removeEventListener("contextmenu", onContextMenu);
    root.removeEventListener("wheel", onWheel);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerout", onPointerOut);
    window.removeEventListener("resize", onResize);
    root.remove();
    root = null;
    entries = [];
    byKey.clear();
    leaving.clear();
    applyPageStyle();
}

function restart() {
    if (!root) return;
    destroy();
    create();
}

const onStoresChange = () => queueRebuild();
const onOrderChange = () => {
    // Discord's list of servers changed (a saved order arriving, or anything else): show it as it is now
    if (previewTree && !drag?.active) { previewTree = null; clearTimeout(pendingTimer); }
    queueRebuild();
};

export default definePlugin({
    name: "GuildDock",
    description: "Experiment: your servers as a dock along the bottom of the screen that magnifies under the mouse, like the macOS Dock",
    authors: [{ name: "Kash", id: 0n }],
    settings,
    managedStyle,

    start() {
        create();
        SelectedGuildStore.addChangeListener(onSelect);
        GuildReadStateStore.addChangeListener(queueStates);
        SortedGuildStore.addChangeListener(onOrderChange);
        GuildStore.addChangeListener(onStoresChange);
    },

    stop() {
        SelectedGuildStore.removeChangeListener(onSelect);
        GuildReadStateStore.removeChangeListener(queueStates);
        SortedGuildStore.removeChangeListener(onOrderChange);
        GuildStore.removeChangeListener(onStoresChange);
        destroy();
        openFolders.clear();
    },
});
