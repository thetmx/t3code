import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedShortcutKeybindingRule,
  type ResolvedKeybindingsConfig,
  type ModelPickerJumpKeybindingCommand,
  type ThreadJumpKeybindingCommand,
  type ThreadTabKeybindingCommand,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  THREAD_TAB_KEYBINDING_COMMANDS,
} from "@t3tools/contracts/keybindings";
import {
  createKeybindingShortcutMatcher,
  duplicateSymbolLetterKey,
  EVENT_CODE_SHORTCUT_KEYS,
  isMacPlatform,
  matchesKeybindingShortcut,
  matchesKeybindingShortcutModifiers,
  normalizeEventKey,
  resolveEventKeys,
  resolveShortcutForComposerModifier,
  type ShortcutEventLike as SharedShortcutEventLike,
  type ShortcutModifierStateLike,
  type ShortcutKeyboardLayoutMap,
  shiftedBracketKey,
  shortcutKeyFromEvent as sharedShortcutKeyFromEvent,
} from "@t3tools/shared/keybindings";
import { isElectron } from "./env";
import { isEditableFocused } from "./lib/editableFocus";
import { isPreviewFocused } from "./lib/previewFocus";
import { isTerminalFocused } from "./lib/terminalFocus";
import { projectScriptIdFromCommand } from "./projectScripts";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";

export type { ShortcutModifierStateLike } from "@t3tools/shared/keybindings";
export function shortcutKeyFromEvent(
  event: Pick<ShortcutEventLike, "key" | "code" | "shiftKey" | "altKey">,
  platform: string,
) {
  const keyboardLayoutMap = getKeyboardLayoutMap();
  return (
    duplicateSymbolLetterKey(event, keyboardLayoutMap) ??
    sharedShortcutKeyFromEvent(
      event,
      isMacPlatform(platform) && event.altKey ? keyboardLayoutMap : undefined,
    )
  );
}

export interface ShortcutEventLike extends SharedShortcutEventLike {
  target?: EventTarget | null;
}

export interface ShortcutMatchContext {
  terminalFocus: boolean;
  terminalOpen: boolean;
  previewFocus: boolean;
  previewOpen: boolean;
  isWeb: boolean;
  isDesktop: boolean;
  editableFocus?: boolean;
  [key: string]: boolean;
}

interface ShortcutMatchOptions {
  platform?: string;
  keyboardLayoutMap?: ShortcutKeyboardLayoutMap;
  context?: Partial<ShortcutMatchContext>;
}

interface ShortcutResolveOptions extends ShortcutMatchOptions {
  /** Context that is costly to read; only read once a shortcut matches the key. */
  readContext?: () => Partial<ShortcutMatchContext>;
  /** The commands the caller handles; when no binding for the key is one, context is never read. */
  matchCommand?: (command: KeybindingCommand) => boolean;
}

interface ResolvedShortcutLabelOptions extends ShortcutMatchOptions {
  platform?: string;
}

const TERMINAL_WORD_BACKWARD = "\u001bb";
const TERMINAL_WORD_FORWARD = "\u001bf";
const TERMINAL_LINE_START = "\u0001";
const TERMINAL_LINE_END = "\u0005";
const TERMINAL_DELETE_TO_LINE_START = "\u0015";
function resolvePlatform(options: ShortcutMatchOptions | undefined): string {
  return options?.platform ?? navigator.platform;
}

function resolveContext(options: ShortcutMatchOptions | undefined): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
    editableFocus: false,
    isMac: isMacPlatform(resolvePlatform(options)),
    ...options?.context,
  };
}

function evaluateWhenNode(node: KeybindingWhenNode, context: ShortcutMatchContext): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Object.hasOwn(context, node.name) && Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

function matchesWhenClause(
  whenAst: KeybindingWhenNode | undefined,
  context: ShortcutMatchContext,
): boolean {
  if (!whenAst) return true;
  return evaluateWhenNode(whenAst, context);
}

export function shortcutConflictKey(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const useMetaForMod = isMacPlatform(platform);
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return [
    shortcut.key,
    metaKey ? "meta" : "",
    ctrlKey ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

export function shortcutForContext(
  binding: ResolvedShortcutKeybindingRule,
  context: Partial<ShortcutMatchContext>,
) {
  return resolveShortcutForComposerModifier(binding, Boolean(context.composerRequiresModifier));
}

/** The key a binding's first press uses: a chord's leader, or the shortcut itself. */
function bindingLeadKey(binding: ResolvedKeybindingRule): string {
  return "shortcut" in binding ? binding.shortcut.key : binding.chord[0].key;
}

function chordConflictKey(
  chord: readonly [KeybindingShortcut, KeybindingShortcut],
  platform: string,
): string {
  return `${shortcutConflictKey(chord[0], platform)} ${shortcutConflictKey(chord[1], platform)}`;
}

/**
 * The binding that actually owns `command`'s shortcut: later rules shadow
 * earlier ones that share a shortcut. A chord's leader press and a plain
 * shortcut on the same key shadow each other the same way, because
 * `resolveShortcutCommand` lets the later rule win.
 */
function effectiveBindingsForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): ResolvedKeybindingRule[] {
  // Only bindings for the same key at or after the command's first rule can claim or shadow it.
  let singleKey: string | null = null;
  let boundKeys: Set<string> | null = null;
  let firstCommandIndex = -1;
  for (let index = 0; index < keybindings.length; index += 1) {
    const binding = keybindings[index];
    if (!binding || binding.command !== command) continue;
    if (firstCommandIndex === -1) firstCommandIndex = index;
    const key = bindingLeadKey(binding);
    if (singleKey === null) {
      singleKey = key;
    } else if (singleKey !== key) {
      boundKeys ??= new Set([singleKey]);
      boundKeys.add(key);
    }
  }
  if (singleKey === null) return [];

  const platform = resolvePlatform(options);
  const context = resolveContext(options);
  const claimed = new Set<string>();
  const effective: ResolvedKeybindingRule[] = [];

  for (let index = keybindings.length - 1; index >= firstCommandIndex; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    const leadKey = bindingLeadKey(binding);
    if (boundKeys === null ? leadKey !== singleKey : !boundKeys.has(leadKey)) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    let effectiveBinding: ResolvedKeybindingRule = binding;
    if ("shortcut" in binding) {
      const shortcut = shortcutForContext(binding, context);
      const key = shortcutConflictKey(shortcut, platform);
      if (claimed.has(`s|${key}`) || claimed.has(`l|${key}`)) continue;
      claimed.add(`s|${key}`);
      if (shortcut !== binding.shortcut) effectiveBinding = { ...binding, shortcut };
    } else {
      const leaderKey = shortcutConflictKey(binding.chord[0], platform);
      const chordKey = chordConflictKey(binding.chord, platform);
      if (claimed.has(`c|${chordKey}`) || claimed.has(`s|${leaderKey}`)) continue;
      claimed.add(`c|${chordKey}`);
      claimed.add(`l|${leaderKey}`);
    }
    if (binding.command === command) {
      effective.push(effectiveBinding);
    }
  }

  return effective;
}

function findEffectiveBindingForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): ResolvedKeybindingRule | null {
  return effectiveBindingsForCommand(keybindings, command, options)[0] ?? null;
}

export function effectiveShortcutsForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut[] {
  return effectiveBindingsForCommand(keybindings, command, options).flatMap((binding) =>
    "shortcut" in binding ? [binding.shortcut] : [],
  );
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutResolveOptions,
): boolean {
  return (
    resolveShortcutCommand(event, keybindings, {
      ...options,
      matchCommand: (candidate) => candidate === command,
    }) === command
  );
}

// Every window-level listener resolves a keydown on its own `when` context. The leader press
// records the pending chord here; the first listener to see the next key snapshots it onto the
// event and clears the live state, so the remaining listeners still resolve that same key as
// the chord's second step.
const CHORD_TIMEOUT_MS = 1500;

interface PendingChord {
  readonly leaderKey: string;
  readonly label: string;
}

let pendingChord: PendingChord | null = null;
let pendingChordTimer: ReturnType<typeof setTimeout> | null = null;
const pendingChordListeners = new Set<() => void>();
const pendingChordAtArrival = new WeakMap<object, PendingChord | null>();

function setPendingChord(next: PendingChord | null): void {
  const labelChanged = pendingChord?.label !== next?.label;
  pendingChord = next;
  if (pendingChordTimer !== null) clearTimeout(pendingChordTimer);
  pendingChordTimer = next === null ? null : setTimeout(cancelPendingChord, CHORD_TIMEOUT_MS);
  if (labelChanged) for (const listener of pendingChordListeners) listener();
}

export function cancelPendingChord(): void {
  setPendingChord(null);
}

/** Label of the leader shortcut while a chord waits for its second key, else null. */
export function getPendingChordLabel(): string | null {
  return pendingChord?.label ?? null;
}

export function subscribePendingChord(listener: () => void): () => void {
  pendingChordListeners.add(listener);
  return () => pendingChordListeners.delete(listener);
}

// The Settings recorder reads raw keypresses, so chords must not react to them.
function isKeybindingCaptureTarget(event: ShortcutEventLike): boolean {
  const target = event.target as { closest?: (selector: string) => unknown } | null | undefined;
  return (
    typeof target?.closest === "function" && target.closest("[data-keybinding-capture]") !== null
  );
}

// Listeners pass only the context they know, so a chord's `when` is judged again
// here with the focus state every listener can read from the document. The
// terminal owns the keyboard and cannot be told to hold a key back, so a chord
// never starts there; plain shortcuts on the leader key still apply.
function chordStartContext(
  event: ShortcutEventLike,
  context: ShortcutMatchContext,
  explicit: Partial<ShortcutMatchContext> | undefined,
): ShortcutMatchContext | null {
  if (context.terminalFocus || isKeybindingCaptureTarget(event)) return null;
  const hasDocument = typeof document !== "undefined";
  if (hasDocument && isTerminalFocused()) return null;
  return {
    ...context,
    editableFocus:
      explicit?.editableFocus ??
      (hasDocument && typeof Element !== "undefined" && isEditableFocused(event.target ?? null)),
    previewFocus: explicit?.previewFocus ?? (hasDocument && isPreviewFocused()),
  };
}

const MODIFIER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
]);

function isModifierOnlyKey(key: string): boolean {
  return MODIFIER_ONLY_KEYS.has(key);
}

function isKeydownLike(event: ShortcutEventLike): boolean {
  return event.type === undefined || event.type === "keydown";
}

function pendingChordForEvent(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  platform: string,
): PendingChord | null {
  // React handlers receive a wrapper; key on the native event the other listeners share.
  const eventKey: object = (event as { nativeEvent?: object }).nativeEvent ?? event;
  if (pendingChordAtArrival.has(eventKey)) return pendingChordAtArrival.get(eventKey) ?? null;

  // Most keys arrive with no chord pending; skip the DOM checks for those.
  const counts =
    pendingChord !== null &&
    isKeydownLike(event) &&
    !event.repeat &&
    !isModifierOnlyKey(event.key) &&
    !isKeybindingCaptureTarget(event);
  const pending = counts ? pendingChord : null;
  pendingChordAtArrival.set(eventKey, pending);
  if (pending === null) return null;

  cancelPendingChord();
  // A key no chord of this leader can take, in any context, is swallowed so
  // it neither types into a field nor fires something the user never meant.
  const expected = keybindings.some(
    (binding) =>
      "chord" in binding &&
      shortcutConflictKey(binding.chord[0], platform) === pending.leaderKey &&
      matchesKeybindingShortcut(event, binding.chord[1], platform),
  );
  if (!expected) {
    event.preventDefault?.();
    event.stopPropagation?.();
  }
  return pending;
}

function beginChord(event: ShortcutEventLike, leader: KeybindingShortcut, platform: string): void {
  if (!isKeydownLike(event)) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  const leaderKey = shortcutConflictKey(leader, platform);
  if (pendingChord?.leaderKey === leaderKey) return;
  setPendingChord({ leaderKey, label: formatShortcutLabel(leader, platform) });
}

/**
 * Whether this key is the second step of a pending chord. Handlers that react
 * to raw keys (type-to-focus, Enter to send) must leave such a key alone.
 */
export function isChordFollowUp(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return pendingChordForEvent(event, keybindings, resolvePlatform(options)) !== null;
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const isDottedI = event.key.toLowerCase() === "i\u0307";
  // An exact match the caller does not handle must still block the dotted-I fallback.
  const match = (fallback: boolean, filter: boolean) =>
    matchShortcutCommand(event, keybindings, options, fallback, filter);
  return match(false, !isDottedI) ?? (isDottedI ? match(true, true) : null);
}

const bindingIndexesByKeyCache = new WeakMap<
  ResolvedKeybindingsConfig,
  ReadonlyMap<string, readonly number[]>
>();

function bindingIndexesByKey(
  keybindings: ResolvedKeybindingsConfig,
): ReadonlyMap<string, readonly number[]> {
  let indexesByKey = bindingIndexesByKeyCache.get(keybindings);
  if (indexesByKey) return indexesByKey;
  const built = new Map<string, number[]>();
  const add = (key: string, index: number) => {
    const indexes = built.get(key);
    if (indexes) indexes.push(index);
    else built.set(key, [index]);
  };
  keybindings.forEach((binding, index) => {
    if ("shortcut" in binding) {
      add(binding.shortcut.key, index);
      return;
    }
    // A chord answers its leader press and, while pending, its second key.
    const [leader, next] = binding.chord;
    add(leader.key, index);
    if (next.key !== leader.key) add(next.key, index);
  });
  indexesByKey = built;
  bindingIndexesByKeyCache.set(keybindings, indexesByKey);
  return indexesByKey;
}

const SHORTCUT_SYMBOL_KEYS: ReadonlySet<string> = new Set(Object.values(EVENT_CODE_SHORTCUT_KEYS));

function matchShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options: ShortcutResolveOptions | undefined,
  allowDottedIFallback: boolean,
  filterCommands: boolean,
): KeybindingCommand | null {
  const platform = resolvePlatform(options);
  // Runs on every keydown: it consumes a pending chord even when nothing below matches.
  const pending = pendingChordForEvent(event, keybindings, platform);
  const { keys, matches: matchesEvent } = createKeybindingShortcutMatcher(
    event,
    platform,
    options?.keyboardLayoutMap ?? getKeyboardLayoutMap(),
    allowDottedIFallback,
  );
  const indexesByKey = bindingIndexesByKey(keybindings);
  const candidates: number[] = [];
  for (const key of keys) {
    const indexes = indexesByKey.get(key);
    if (indexes) candidates.push(...indexes);
  }
  if (candidates.length === 0) return null;
  // A typed symbol ranks first, then the bracket a Shift-typed brace stands for; the US position
  // is only a fallback (a JIS "[" key sits at BracketRight and must not resolve to "]").
  const typedKey = normalizeEventKey(event.key);
  const bracketKey = shiftedBracketKey(event);
  const typedSymbol = SHORTCUT_SYMBOL_KEYS.has(typedKey) || bracketKey ? typedKey : undefined;
  const typedRank = (index: number) => {
    const binding = keybindings[index];
    const key =
      binding &&
      ("shortcut" in binding ? binding.shortcut.key : binding.chord[pending ? 1 : 0].key);
    return key === typedSymbol ? 2 : key === bracketKey ? 1 : 0;
  };
  candidates.sort((left, right) => typedRank(right) - typedRank(left) || right - left);
  const matchesKey = (binding: ResolvedKeybindingRule) => {
    if ("chord" in binding) {
      const [leader, next] = binding.chord;
      return pending
        ? shortcutConflictKey(leader, platform) === pending.leaderKey && matchesEvent(next)
        : matchesEvent(leader);
    }
    if (pending) return false;
    const modifierShortcut = resolveShortcutForComposerModifier(binding, true);
    return (
      matchesEvent(binding.shortcut) ||
      (modifierShortcut !== binding.shortcut && matchesEvent(modifierShortcut))
    );
  };
  const matchCommand = filterCommands ? options?.matchCommand : undefined;
  if (
    matchCommand &&
    !candidates.some((index) => {
      const binding = keybindings[index];
      return binding !== undefined && matchCommand(binding.command) && matchesKey(binding);
    })
  ) {
    return null;
  }
  // Most keydowns match no shortcut, so the when-clause context is only built once one does.
  let context: ShortcutMatchContext | undefined;
  let explicitContext: Partial<ShortcutMatchContext> | undefined;
  const readContext = () => {
    if (context) return context;
    const extraContext = options?.readContext?.();
    explicitContext = extraContext ? { ...options?.context, ...extraContext } : options?.context;
    const resolved = resolveContext(
      explicitContext ? { ...options, context: explicitContext } : options,
    );
    if (explicitContext?.editableFocus === undefined && typeof document !== "undefined") {
      resolved.editableFocus = isEditableFocused(event.target ?? document.activeElement);
    }
    context = resolved;
    return resolved;
  };

  for (const index of candidates) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesKey(binding)) continue;
    const bindingContext = readContext();
    if ("chord" in binding) {
      if (!matchesWhenClause(binding.whenAst, bindingContext)) continue;
      if (pending) return binding.command;
      const startContext = chordStartContext(event, bindingContext, explicitContext);
      if (!startContext || !matchesWhenClause(binding.whenAst, startContext)) continue;
      beginChord(event, binding.chord[0], platform);
      return null;
    }
    const contextDependent = resolveShortcutForComposerModifier(binding, true) !== binding.shortcut;
    if (contextDependent && !matchesEvent(shortcutForContext(binding, bindingContext))) continue;
    if (!matchesWhenClause(binding.whenAst, bindingContext)) continue;
    return binding.command;
  }
  return null;
}

export function resolveChatShortcutCommand(
  event: ShortcutEventLike,
  primaryKeybindings: ResolvedKeybindingsConfig,
  activeKeybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): KeybindingCommand | null {
  const primaryCommand = resolveShortcutCommand(event, primaryKeybindings, options);
  if (primaryCommand !== null && projectScriptIdFromCommand(primaryCommand) === null) {
    return primaryCommand;
  }

  const activeCommand = resolveShortcutCommand(event, activeKeybindings, {
    ...options,
    matchCommand: (command) =>
      projectScriptIdFromCommand(command) !== null && (options?.matchCommand?.(command) ?? true),
  });
  if (activeCommand === null || projectScriptIdFromCommand(activeCommand) === null) return null;
  // An app shortcut the caller ignores must still shadow a script bound to the same keys.
  const { matchCommand: _, ...unfiltered } = options ?? {};
  const shadow = primaryCommand ?? resolveShortcutCommand(event, primaryKeybindings, unfiltered);
  return shadow !== null && projectScriptIdFromCommand(shadow) === null ? shadow : activeCommand;
}

export function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  if (key === "pageup") return "PageUp";
  if (key === "pagedown") return "PageDown";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutKeyParts(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): readonly string[] {
  const useMetaForMod = isMacPlatform(platform);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const parts: string[] = [];
  if (showCtrl) parts.push(useMetaForMod ? "\u2303" : "Ctrl");
  if (showAlt) parts.push(useMetaForMod ? "\u2325" : "Alt");
  if (showShift) parts.push(useMetaForMod ? "\u21e7" : "Shift");
  if (showMeta) parts.push(useMetaForMod ? "\u2318" : "Meta");
  parts.push(formatShortcutKeyLabel(shortcut.key));
  return parts;
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const parts = formatShortcutKeyParts(shortcut, platform);
  return isMacPlatform(platform) ? parts.join("") : parts.join("+");
}

/** `⌘G X` for a chord, `⌘K` for a plain shortcut. */
export function formatBindingLabel(
  binding: ResolvedKeybindingRule,
  platform = navigator.platform,
): string {
  if ("shortcut" in binding) return formatShortcutLabel(binding.shortcut, platform);
  return binding.chord.map((step) => formatShortcutLabel(step, platform)).join(" ");
}

const PLATFORM_WHEN_IDENTIFIERS = new Set(["isMac", "isDesktop", "isWeb"]);

/**
 * The focus or panel state the latest rule for a command that can apply here requires, so a
 * label can name a binding that only applies there. Platform identifiers keep their real values.
 */
export function shortcutContextForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): Partial<ShortcutMatchContext> {
  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const rule = keybindings[index];
    if (rule?.command !== command) continue;
    const context: Partial<ShortcutMatchContext> = { ...options?.context };
    const collect = (node: KeybindingWhenNode | undefined): void => {
      if (node?.type === "and") {
        collect(node.left);
        collect(node.right);
      } else if (node?.type === "or") {
        collect(node.left);
      } else if (node?.type === "identifier" && !PLATFORM_WHEN_IDENTIFIERS.has(node.name)) {
        context[node.name] ??= true;
      }
    };
    collect(rule.whenAst);
    // Skips rules disabled with `false`, written for another platform, or shadowed there.
    if (effectiveBindingsForCommand(keybindings, command, { ...options, context }).length > 0) {
      return context;
    }
  }
  return options?.context ?? {};
}

export function shortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand | null,
  options?: string | ResolvedShortcutLabelOptions,
): string | null {
  if (command === null) return null;
  const resolvedOptions =
    typeof options === "string"
      ? ({ platform: options } satisfies ResolvedShortcutLabelOptions)
      : options;
  const platform = resolvePlatform(resolvedOptions);
  const binding = findEffectiveBindingForCommand(keybindings, command, resolvedOptions);
  return binding ? formatBindingLabel(binding, platform) : null;
}

export function threadJumpCommandForIndex(index: number): ThreadJumpKeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function threadJumpIndexFromCommand(command: string): number | null {
  const index = THREAD_JUMP_KEYBINDING_COMMANDS.indexOf(command as ThreadJumpKeybindingCommand);
  return index === -1 ? null : index;
}

/** Zero-based: 0 is the conversation and each later index is the next tab beside it. */
export function threadTabIndexFromCommand(command: string): number | null {
  const index = THREAD_TAB_KEYBINDING_COMMANDS.indexOf(command as ThreadTabKeybindingCommand);
  return index === -1 ? null : index;
}

/**
 * The tab a keypress asks for, matched without resolving chords so a terminal can ask before
 * deciding whether to keep the key.
 */
export function threadTabShortcutIndex(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): number | null {
  for (const [index, command] of THREAD_TAB_KEYBINDING_COMMANDS.entries()) {
    if (matchesCommandShortcut(event, keybindings, command, options)) return index;
  }
  return null;
}

export function threadTraversalDirectionFromCommand(
  command: string | null,
): "previous" | "next" | null {
  if (command === "thread.previous") return "previous";
  if (command === "thread.next") return "next";
  return null;
}

export function threadAttentionTraversalDirectionFromCommand(
  command: string | null,
): "previous" | "next" | null {
  if (command === "thread.previousAttention") return "previous";
  if (command === "thread.nextAttention") return "next";
  return null;
}

export function isThreadNavigationShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const command = resolveShortcutCommand(event, keybindings, options);
  return (
    threadTraversalDirectionFromCommand(command) !== null ||
    threadAttentionTraversalDirectionFromCommand(command) !== null ||
    threadJumpIndexFromCommand(command ?? "") !== null
  );
}

export function shouldShowThreadJumpHintsForModifiers(
  modifiers: ShortcutModifierStateLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  // Holding a modifier is routine in a shell (Ctrl+C, Ctrl+R), so don't flash hints over it.
  if (resolveContext(options).terminalFocus) {
    return false;
  }

  const platform = resolvePlatform(options);

  for (const command of THREAD_JUMP_KEYBINDING_COMMANDS) {
    const binding = findEffectiveBindingForCommand(keybindings, command, options);
    if (!binding || !("shortcut" in binding)) continue;
    if (matchesKeybindingShortcutModifiers(modifiers, binding.shortcut, platform)) {
      return true;
    }
  }

  return false;
}

export function modelPickerJumpCommandForIndex(
  index: number,
): ModelPickerJumpKeybindingCommand | null {
  return MODEL_PICKER_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function modelPickerJumpIndexFromCommand(command: string): number | null {
  const index = MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.indexOf(
    command as ModelPickerJumpKeybindingCommand,
  );
  return index === -1 ? null : index;
}

export function isTerminalToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.toggle", options);
}

export function isTerminalSplitShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.split", options);
}

export function isTerminalSplitVerticalShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.splitVertical", options);
}

export function isTerminalNewShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.new", options);
}

export function isTerminalCycleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const command = resolveShortcutCommand(event, keybindings, options);
  return command === "terminal.previous" || command === "terminal.next";
}

export function isTerminalCloseShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.close", options);
}

export function isDiffToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "diff.toggle", options);
}

export function isSidebarToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutResolveOptions,
): boolean {
  if (!matchesCommandShortcut(event, keybindings, "sidebar.toggle", options)) return false;
  // A focused terminal owns Ctrl chords, such as tmux's Ctrl+B prefix; Cmd never reaches it.
  return !(
    event.ctrlKey &&
    (options?.readContext?.().terminalFocus ?? options?.context?.terminalFocus)
  );
}

export function isOpenFavoriteEditorShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return (
    event.repeat !== true &&
    matchesCommandShortcut(event, keybindings, "editor.openFavorite", options)
  );
}

/**
 * Whether the keypress should bold text in the rich-text composer: Mod+B
 * without extra modifiers, with text selected. Tiptap binds the same chord, so
 * app shortcuts captured ahead of the editor yield only in that case. With no
 * selection an app binding on the chord wins (the sidebar toggle by default).
 */
export function isRichTextBoldShortcut(
  event: ShortcutEventLike,
  selection: Pick<Selection, "isCollapsed"> | null,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }
  return (
    selection !== null &&
    !selection.isCollapsed &&
    resolveEventKeys(event).has("b") &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey
  );
}

/**
 * The mark chords the rich-text composer binds: Mod+B, Mod+I, Mod+E and Mod+Shift+S, plus
 * Mod+Shift+B and Mod+Shift+I, which Tiptap's uppercase Mod-B and Mod-I bindings also claim.
 */
export function isRichTextFormattingShortcut(event: ShortcutEventLike): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  const keys = resolveEventKeys(event);
  if (event.shiftKey) return keys.has("s") || keys.has("b") || keys.has("i");
  return keys.has("b") || keys.has("i") || keys.has("e");
}

export function isTerminalClearShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }

  const key = event.key.toLowerCase();

  if (key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    return true;
  }

  return (
    isMacPlatform(platform) &&
    key === "k" &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

/** Cmd+F on macOS. Elsewhere Ctrl+Shift+F, like the terminal's copy and select all, so Ctrl+F still reaches the shell. */
export function isTerminalFindShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") return false;
  if (event.altKey || !resolveEventKeys(event).has("f")) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}

export function isUseSelectionForFindShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  return (
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    isMacPlatform(platform) &&
    resolveEventKeys(event).has("e")
  );
}

/** The system copy chord, which is not a configurable command. */
export const COPY_SHORTCUT: KeybindingShortcut = {
  key: "c",
  modKey: true,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
};

/** Mod+G steps an open find bar to the next match and Mod+Shift+G to the previous one. */
export function findStepFromShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): 1 | -1 | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (event.altKey || !resolveEventKeys(event).has("g")) return null;
  const mod = isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!mod) return null;
  return event.shiftKey ? -1 : 1;
}

/** The step a key asks of a find bar: Enter in its input, or Mod+G anywhere in the bar. */
export function findBarStepFromKey(
  event: KeyboardEvent,
  input: HTMLInputElement | null,
): 1 | -1 | null {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.key === "Enter" && event.target === input) {
    if (event.altKey || event.ctrlKey || event.metaKey) return null;
    return event.shiftKey ? -1 : 1;
  }
  return findStepFromShortcut(event);
}

export function terminalDeleteShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (!isMacPlatform(platform)) {
    return null;
  }

  const key = normalizeEventKey(event.key);
  if (key !== "backspace") {
    return null;
  }

  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    ? TERMINAL_DELETE_TO_LINE_START
    : null;
}

export function terminalNavigationShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (event.shiftKey) return null;

  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") {
    return null;
  }

  const moveWord = key === "arrowleft" ? TERMINAL_WORD_BACKWARD : TERMINAL_WORD_FORWARD;
  const moveLine = key === "arrowleft" ? TERMINAL_LINE_START : TERMINAL_LINE_END;

  if (isMacPlatform(platform)) {
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      return moveWord;
    }
    if (event.metaKey && !event.altKey && !event.ctrlKey) {
      return moveLine;
    }
    return null;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    return moveWord;
  }

  return null;
}
