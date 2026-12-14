/**
 * AgentMessageView tests (perf SDD §3.6/§4.3, stage S3).
 *
 * Acceptance: the component renders the same DOM shape as the former inline
 * agent-message branch in SessionView (.agent-block > .agent-content
 * .markdown-body, streaming class bound to isStreaming, innerHTML =
 * renderMarkdown(content)); re-rendering with unchanged content does NOT
 * re-run renderMarkdown (spy call count stays put — the whole point of the
 * extraction), while a content change re-runs it exactly once.
 *
 * renderMarkdown is module-mocked with a counting wrapper around the real
 * implementation, so the HTML output stays the production one.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AgentMessageView from "../components/session/AgentMessageView.vue";
import { renderMarkdown, sanitizeViewHtml } from "../utils/markdown";
import type * as Markdown from "../utils/markdown";

vi.mock("../utils/markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof Markdown>();
  return { ...actual, renderMarkdown: vi.fn(actual.renderMarkdown) };
});

const renderMarkdownSpy = vi.mocked(renderMarkdown);

let wrapper: ReturnType<typeof mount> | undefined;

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  renderMarkdownSpy.mockClear();
});

// ============================================================================
// DOM structure (byte-identical to the former inline branch)
// ============================================================================

describe("DOM structure", () => {
  it("renders .agent-block > .agent-content.markdown-body with the renderer output", () => {
    const content = "# Hello **world**\n\n```js\nconst a = 1;\n```";
    wrapper = mount(AgentMessageView, { props: { content, isStreaming: true } });

    expect(wrapper.find(".agent-block").exists()).toBe(true);
    const body = wrapper.find(".agent-block > .agent-content.markdown-body");
    expect(body.exists()).toBe(true);
    expect(body.classes()).toContain("streaming");
    expect(body.element.innerHTML).toBe(sanitizeViewHtml(renderMarkdown(content)));
    // The copy button markup (delegated click handling) is part of the HTML.
    expect(body.element.innerHTML).toContain("code-copy-btn");
  });

  it("binds the streaming class to isStreaming without touching content", async () => {
    wrapper = mount(AgentMessageView, { props: { content: "plain text", isStreaming: false } });
    expect(wrapper.find(".agent-content").classes()).not.toContain("streaming");

    await wrapper.setProps({ isStreaming: true });
    expect(wrapper.find(".agent-content").classes()).toContain("streaming");
    // Class-only re-render: markdown is not recomputed.
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// Markdown memoization (component-boundary render scope)
// ============================================================================

describe("markdown memoization", () => {
  it("does not re-run renderMarkdown when content is unchanged", async () => {
    wrapper = mount(AgentMessageView, { props: { content: "streaming answer draft", isStreaming: true } });
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);

    // Re-render with the same content (only isStreaming flips): no re-parse.
    await wrapper.setProps({ isStreaming: false });
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);

    // Same content again — still one call.
    await wrapper.setProps({ isStreaming: true });
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);
  });

  it("re-runs renderMarkdown exactly once when content changes", async () => {
    wrapper = mount(AgentMessageView, { props: { content: "first", isStreaming: true } });
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ content: "second" });
    expect(renderMarkdownSpy).toHaveBeenCalledTimes(2);
    // The DOM follows the new content.
    expect(wrapper.find(".agent-content").element.innerHTML).toBe(sanitizeViewHtml(renderMarkdown("second")));
  });
});

describe("sanitized view", () => {
  it("renders the purified DOM and drops malicious HTML and fake file links", () => {
    const content = [
      '<script>alert(1)</script><img src="https://evil.test/x.png" onerror="alert(1)">',
      "",
      "![内部图](file:///C:/secret.png)",
      "",
      "[发言稿.docx](file:///C:/secret/发言稿.docx)",
      "",
      "[点我](javascript:alert(1))",
      "",
      "[说明](https://example.com/a)",
    ].join("\n");
    wrapper = mount(AgentMessageView, { props: { content, isStreaming: false } });
    const body = wrapper.get(".agent-content");
    const html = body.element.innerHTML;
    expect(html).toBe(sanitizeViewHtml(renderMarkdown(content)));
    expect(body.find("script").exists()).toBe(false);
    expect(body.find("img").exists()).toBe(false);
    expect(body.find("a[href^='file:']").exists()).toBe(false);
    expect(body.find("a[href^='javascript:']").exists()).toBe(false);
    expect(html).toContain("内部图");
    expect(html).not.toContain("file:");
    const safe = body.get("a[href='https://example.com/a']");
    expect(safe.attributes("target")).toBe("_blank");
    expect(safe.attributes("rel")).toContain("noopener");
    expect(safe.attributes("rel")).toContain("noreferrer");
  });

  it("copies the displayed article without Markdown syntax or button labels", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    wrapper = mount(AgentMessageView, {
      props: { content: "# 家书\n\n亲爱的**妈妈**，见字如面。", isStreaming: false },
    });
    await wrapper.get(".copy-answer").trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^家书\s+亲爱的妈妈，见字如面。$/));
    expect(wrapper.get(".copy-answer").text()).toBe("已复制");
  });

  it("copies a code block from this component", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    wrapper = mount(AgentMessageView, {
      props: { content: "```js\nconst a = 1;\n```", isStreaming: false },
    });
    await wrapper.get(".code-copy-btn").trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("const a = 1"));
  });
});
