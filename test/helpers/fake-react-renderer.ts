import type { ReactNamespace } from "@buzz/author";

export type RenderedNode = {
  $$type: "rendered-node";
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

type HookSlot =
  | { kind: "state"; value: unknown }
  | { kind: "effect"; deps: readonly unknown[] | undefined; cleanup?: () => void }
  | { kind: "memo"; deps: readonly unknown[] | undefined; value: unknown }
  | { kind: "ref"; ref: { current: unknown } };

type PendingEffect = {
  slotIndex: number;
  effect: () => void | (() => void);
  deps: readonly unknown[] | undefined;
};

type ComponentInstance = {
  component: (props: Record<string, unknown>) => unknown;
  hooks: HookSlot[];
  pendingEffects: PendingEffect[];
  mounted: boolean;
};

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

export type StatefulFakeReact = {
  react: ReactNamespace;
  mount<P extends Record<string, unknown>>(
    Component: (props: P) => unknown,
    initialProps: P,
  ): MountedComponent<P>;
};

export type MountedComponent<P extends Record<string, unknown>> = {
  tree: unknown;
  rerender(nextProps?: P): unknown;
  flush(): Promise<unknown>;
  unmount(): void;
  findAll(predicate: (node: RenderedNode) => boolean): RenderedNode[];
  find(predicate: (node: RenderedNode) => boolean): RenderedNode | undefined;
  text(): string;
};

const FRAGMENT = Symbol.for("fake.react.fragment");

export function createStatefulFakeReact(): StatefulFakeReact {
  const instances = new Map<string, ComponentInstance>();
  let activeInstance: ComponentInstance | null = null;
  let activeHookIndex = 0;
  let activeRerender: (() => void) | null = null;
  let renderScheduled = false;

  const createElement = (
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): RenderedNode => {
    const flatChildren = children.flat(Infinity);
    const mergedProps: Record<string, unknown> = { ...(props ?? {}) };
    if (flatChildren.length > 0 && mergedProps.children === undefined) {
      mergedProps.children = flatChildren.length === 1 ? flatChildren[0] : flatChildren;
    }
    return {
      $$type: "rendered-node",
      type,
      props: mergedProps,
      children: flatChildren,
    };
  };

  function ensureInstance(): ComponentInstance {
    if (!activeInstance) {
      throw new Error("Hooks can only be called inside a rendered component");
    }
    return activeInstance;
  }

  const react = {
    createElement,
    Fragment: FRAGMENT,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = ensureInstance();
      const idx = activeHookIndex++;
      if (idx >= inst.hooks.length) {
        const value = typeof initial === "function" ? (initial as () => T)() : initial;
        inst.hooks.push({ kind: "state", value });
      }
      const slot = inst.hooks[idx] as { kind: "state"; value: T };
      const schedule = activeRerender;
      const setState = (next: T | ((prev: T) => T)) => {
        const nextValue =
          typeof next === "function" ? (next as (prev: T) => T)(slot.value) : next;
        if (Object.is(nextValue, slot.value)) return;
        slot.value = nextValue;
        if (schedule && !renderScheduled) {
          renderScheduled = true;
          queueMicrotask(() => {
            renderScheduled = false;
            schedule();
          });
        }
      };
      return [slot.value, setState];
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
      const inst = ensureInstance();
      const idx = activeHookIndex++;
      if (idx >= inst.hooks.length) {
        inst.hooks.push({ kind: "effect", deps: undefined });
        inst.pendingEffects.push({ slotIndex: idx, effect, deps });
      } else {
        const slot = inst.hooks[idx] as {
          kind: "effect";
          deps: readonly unknown[] | undefined;
          cleanup?: () => void;
        };
        if (depsChanged(slot.deps, deps)) {
          inst.pendingEffects.push({ slotIndex: idx, effect, deps });
        }
      }
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const inst = ensureInstance();
      const idx = activeHookIndex++;
      if (idx >= inst.hooks.length) {
        const value = factory();
        inst.hooks.push({ kind: "memo", deps, value });
        return value;
      }
      const slot = inst.hooks[idx] as {
        kind: "memo";
        deps: readonly unknown[] | undefined;
        value: T;
      };
      if (depsChanged(slot.deps, deps)) {
        slot.deps = deps;
        slot.value = factory();
      }
      return slot.value;
    },
    useCallback<T>(fn: T, deps: readonly unknown[]): T {
      return react.useMemo(() => fn, deps);
    },
    useRef<T>(current: T): { current: T } {
      const inst = ensureInstance();
      const idx = activeHookIndex++;
      if (idx >= inst.hooks.length) {
        const ref = { current };
        inst.hooks.push({ kind: "ref", ref });
        return ref;
      }
      return (inst.hooks[idx] as { kind: "ref"; ref: { current: T } }).ref;
    },
  } as unknown as ReactNamespace;

  function mount<P extends Record<string, unknown>>(
    RootComponent: (props: P) => unknown,
    initialProps: P,
  ): MountedComponent<P> {
    const rootId = `root-${Math.random().toString(36).slice(2)}`;
    let currentProps = initialProps;
    let mounted = true;
    let currentTree: unknown = null;
    const touchedPaths = new Set<string>();

    function renderNode(node: unknown, path: string): unknown {
      if (node === null || node === undefined || typeof node === "boolean") {
        return null;
      }
      if (typeof node === "string" || typeof node === "number") {
        return String(node);
      }
      if (Array.isArray(node)) {
        return node.map((child, idx) => renderNode(child, `${path}[${idx}]`));
      }
      if (typeof node !== "object" || (node as { $$type?: unknown }).$$type !== "rendered-node") {
        if (typeof node === "object" && (node as { $$type?: unknown }).$$type === "fake-element") {
          const fake = node as { type: unknown; props: Record<string, unknown>; children: unknown[] };
          const normalized: RenderedNode = {
            $$type: "rendered-node",
            type: fake.type,
            props: fake.props,
            children: fake.children,
          };
          return renderNode(normalized, path);
        }
        return node;
      }

      const vnode = node as RenderedNode;
      if (typeof vnode.type === "function") {
        const fn = vnode.type as (props: Record<string, unknown>) => unknown;
        const keyPart = vnode.props.key !== undefined ? `:k=${String(vnode.props.key)}` : "";
        const instanceKey = `${path}:${fn.name || "anon"}${keyPart}`;
        touchedPaths.add(instanceKey);

        let inst = instances.get(instanceKey);
        if (!inst || inst.component !== fn) {
          if (inst) cleanupInstance(inst);
          inst = { component: fn, hooks: [], pendingEffects: [], mounted: true };
          instances.set(instanceKey, inst);
        }

        const prevInstance = activeInstance;
        const prevHookIndex = activeHookIndex;
        const prevRerender = activeRerender;
        activeInstance = inst;
        activeHookIndex = 0;
        activeRerender = performRender;
        let rendered: unknown;
        try {
          rendered = fn(vnode.props);
        } finally {
          activeInstance = prevInstance;
          activeHookIndex = prevHookIndex;
          activeRerender = prevRerender;
        }
        return renderNode(rendered, `${instanceKey}>`);
      }

      const childrenSource =
        vnode.children.length > 0
          ? vnode.children
          : vnode.props.children !== undefined
            ? Array.isArray(vnode.props.children)
              ? vnode.props.children
              : [vnode.props.children]
            : [];

      const renderedChildren = childrenSource.map((child, idx) =>
        renderNode(child, `${path}.${String(vnode.type)}[${idx}]`),
      );

      return {
        $$type: "rendered-node",
        type: vnode.type,
        props: vnode.props,
        children: renderedChildren,
      } satisfies RenderedNode;
    }

    function cleanupInstance(inst: ComponentInstance): void {
      inst.mounted = false;
      for (const slot of inst.hooks) {
        if (slot.kind === "effect" && slot.cleanup) {
          try {
            slot.cleanup();
          } catch {
            // Ignore cleanup errors during unmount.
          }
          slot.cleanup = undefined;
        }
      }
      inst.pendingEffects = [];
    }

    function runPendingEffects(): void {
      for (const [key, inst] of Array.from(instances.entries())) {
        if (!key.startsWith(rootId)) continue;
        if (!touchedPaths.has(key)) {
          cleanupInstance(inst);
          instances.delete(key);
          continue;
        }
        const pending = inst.pendingEffects.splice(0, inst.pendingEffects.length);
        for (const entry of pending) {
          const slot = inst.hooks[entry.slotIndex] as {
            kind: "effect";
            deps: readonly unknown[] | undefined;
            cleanup?: () => void;
          };
          if (slot.cleanup) {
            try {
              slot.cleanup();
            } catch {
              // Ignore prior cleanup errors.
            }
            slot.cleanup = undefined;
          }
          slot.deps = entry.deps;
          const cleanup = entry.effect();
          if (typeof cleanup === "function") {
            slot.cleanup = cleanup;
          }
        }
      }
    }

    function performRender(): unknown {
      if (!mounted) return currentTree;
      touchedPaths.clear();
      currentTree = renderNode(
        createElement(RootComponent as unknown, currentProps),
        rootId,
      );
      runPendingEffects();
      return currentTree;
    }

    performRender();

    const handle: MountedComponent<P> = {
      get tree() {
        return currentTree;
      },
      rerender(nextProps?: P) {
        if (nextProps !== undefined) {
          currentProps = nextProps;
        }
        return performRender();
      },
      async flush() {
        for (let i = 0; i < 10; i++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          performRender();
        }
        return currentTree;
      },
      unmount() {
        mounted = false;
        for (const [key, inst] of Array.from(instances.entries())) {
          if (key.startsWith(rootId)) {
            cleanupInstance(inst);
            instances.delete(key);
          }
        }
      },
      findAll(predicate) {
        const out: RenderedNode[] = [];
        visitTree(currentTree, (node) => {
          if (predicate(node)) out.push(node);
        });
        return out;
      },
      find(predicate) {
        return handle.findAll(predicate)[0];
      },
      text() {
        return extractText(currentTree);
      },
    };

    return handle;
  }

  return { react, mount };
}

function visitTree(node: unknown, fn: (n: RenderedNode) => void): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) visitTree(item, fn);
    return;
  }
  if (typeof node === "object" && (node as { $$type?: unknown }).$$type === "rendered-node") {
    const rendered = node as RenderedNode;
    fn(rendered);
    for (const child of rendered.children) {
      visitTree(child, fn);
    }
    for (const key of ["label", "description", "error", "actions", "title", "subtitle", "trailing", "action"]) {
      const val = rendered.props[key];
      if (val && typeof val === "object") {
        visitTree(val, fn);
      }
    }
  }
}

export function extractText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).filter(Boolean).join(" ");
  if (typeof node === "object" && (node as { $$type?: unknown }).$$type === "rendered-node") {
    const rendered = node as RenderedNode;
    const parts: string[] = [];
    for (const key of ["label", "description", "error", "title", "subtitle"]) {
      const val = rendered.props[key];
      if (val !== undefined && val !== null) {
        const t = extractText(val);
        if (t) parts.push(t);
      }
    }
    for (const child of rendered.children) {
      const t = extractText(child);
      if (t) parts.push(t);
    }
    return parts.join(" ");
  }
  return "";
}
