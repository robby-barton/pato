import { describe, expect, test } from "bun:test";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildDiscussionRequest,
  NewDiscussionDialog,
  NewDiscussionForm,
} from "./NewDiscussionDialog.tsx";
import { FIELD_CLASSES } from "./NewPlanDialog.tsx";
import { Dialog } from "./ui/dialog.tsx";

const REPO_PATH = "/home/dev/work/backend";

function render(props: Partial<ComponentProps<typeof NewDiscussionForm>> = {}) {
  return renderToStaticMarkup(
    createElement(
      Dialog,
      null,
      createElement(NewDiscussionForm, {
        repos: [{ name: "api", path: REPO_PATH, displayPath: "~/work/backend", isRecent: true }],
        reposLoading: false,
        repo: REPO_PATH,
        title: "",
        prompt: "How should we cache sessions?",
        submitting: false,
        submitError: null,
        onRepoChange: () => {},
        onTitleChange: () => {},
        onPromptChange: () => {},
        onSubmit: () => {},
        ...props,
      }),
    ),
  );
}

const submitButton = (html: string) => /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0];
const repoHint = "Select or enter a repository path.";

describe("NewDiscussionForm", () => {
  test.each([
    ["the prompt is empty", { prompt: "" }],
    ["the prompt is whitespace", { prompt: " \n " }],
    ["a request is in flight", { submitting: true }],
    ["the repo and prompt are empty", { repo: "", prompt: "" }],
  ])("disables submit while %s", (_case, props) => {
    expect(submitButton(render(props))).toContain('disabled=""');
  });

  test("enables submit with a repo and prompt, without a title", () => {
    const html = render();

    expect(submitButton(html)).toBeDefined();
    expect(submitButton(html)).not.toContain('disabled=""');
    expect(html).toContain('value="~/work/backend"');
    expect(html).not.toContain(repoHint);
    expect(html).not.toContain('role="alert"');
  });

  test.each([
    ["empty", ""],
    ["whitespace", "   "],
  ])("allows submit without an error while the repo is %s", (_case, repo) => {
    const html = render({ repo });

    expect(submitButton(html)).toBeDefined();
    expect(submitButton(html)).not.toContain('disabled=""');
    expect(html).not.toContain(repoHint);
    expect(html).not.toContain('aria-invalid="true"');
  });

  test("says that the repository is optional", () => {
    const html = render({ repo: "" });

    expect(html).toContain(">Repository path (optional)</label>");
    expect(html).toContain("Leave blank to start a general chat without a repository.");
  });

  test("words the trigger, prompt, and submit button as a chat", () => {
    const trigger = renderToStaticMarkup(
      createElement(NewDiscussionDialog, { recentRepos: [], onCreated: () => {} }),
    );
    expect(trigger).toContain("New Chat</button>");
    expect(render()).toContain('placeholder="What do you want to chat about?"');
    expect(render()).toContain("Start chat</button>");
  });

  test("sizes the repo input, title input, and prompt textarea for touch devices", () => {
    const fields = render().match(/<(input|textarea)[^>]*>/g) ?? [];

    expect(fields).toHaveLength(3);
    for (const field of fields) expect(field).toContain(`class="${FIELD_CLASSES} `);
    expect(FIELD_CLASSES.split(" ")).toContain("text-base");
    expect(FIELD_CLASSES.split(" ")).toContain("pointer-fine:text-sm");
  });

  test("shows a submit error inline as an alert", () => {
    expect(render({ submitError: "Repository not found" })).toMatch(
      /<p role="alert"[^>]*>Repository not found<\/p>/,
    );
  });
});

describe("buildDiscussionRequest", () => {
  test("builds a repo-scoped request from trimmed fields", () => {
    expect(
      buildDiscussionRequest({
        repo: ` ${REPO_PATH} `,
        title: "  Session caching ",
        prompt: "\nHow should we cache sessions?\n",
      }),
    ).toEqual({
      scope: "repo",
      repoPath: REPO_PATH,
      title: "Session caching",
      initialMessage: "How should we cache sessions?",
    });
  });

  test.each([
    ["empty", ""],
    ["whitespace", "  \t "],
  ])("builds a general request without a repoPath while the repo is %s", (_case, repo) => {
    const request = buildDiscussionRequest({ repo, title: " Naming ", prompt: " Ideas? " });

    expect(request).toStrictEqual({ scope: "general", title: "Naming", initialMessage: "Ideas?" });
    expect(request).not.toHaveProperty("repoPath");
  });

  test("leaves out a blank title", () => {
    const request = buildDiscussionRequest({ repo: REPO_PATH, title: "  ", prompt: "Ideas?" });

    expect(request.title).toBeUndefined();
  });
});
