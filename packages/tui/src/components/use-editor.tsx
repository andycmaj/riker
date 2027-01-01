// $EDITOR in an embedded terminal on the Canvas: a draft, a brief, a chat
// message or a doc. The file goes through core/drafts; what comes back is
// handed to the desk.

import { useFocus } from "@andycmaj/opentui-app";
import { useToast } from "../context/toast";
import { useRiker, ViewMode } from "../context/riker";
import { useTerminals } from "../context/terminals";
import {
  draftFile,
  readComposed,
  readDraft,
  removeDraft,
  writeDraft,
} from "@riker/core/drafts";
import { configTrouble, needsRestart } from "@riker/core/config";
import { paths } from "@riker/core/paths";
import { taskRef } from "@riker/core/rows";
import type { TaskRow } from "@riker/core/types";

export const EDITOR_ID = "editor";

// Empty counts as unset, as in git.
const ownEditor = () => process.env.VISUAL || process.env.EDITOR;

export function useEditor() {
  const riker = useRiker();
  const terminals = useTerminals();
  const { setActivePane } = useFocus();
  const { showToast } = useToast();
  const desk = riker.desk;

  // done runs when the editor exits, before the Canvas comes back; after
  // says where the keys go then, the Canvas unless given.
  function openEditor(
    file: string,
    title: string,
    done?: (code: number | null) => void,
    after: () => void = () => setActivePane("canvas"),
  ) {
    riker.setMode(ViewMode.chat);
    terminals.close(EDITOR_ID);
    const editor = ownEditor() || "vi";
    terminals.open({
      id: EDITOR_ID,
      title,
      kind: "editor",
      argv: ["sh", "-c", `${editor} "$1"`, "editor", file],
      onExit: (code) => {
        // Before close: closing gives the Canvas back, and what comes back
        // may read what done leaves.
        done?.(code);
        terminals.close(EDITOR_ID);
        after();
      },
    });
    // From the Board, this pane's focus is gone with it: Chat takes it.
    setTimeout(() => riker.setWantsCanvas(true), 0);
  }

  // config.json itself, over Home, and back to Home once it closes. The
  // config source reads a save by itself; this says what waits for a
  // restart, or that the file does not parse.
  function editConfig() {
    const was = desk.config();
    const file = paths.config();
    riker.selectTask(riker.homeId);
    if (!ownEditor()) {
      showToast("EDITOR is not set: opened in vi", 5000);
    }
    openEditor(
      file,
      "config.json",
      () => {
        const trouble = configTrouble(file);
        if (trouble) {
          showToast(
            `config.json is not valid (${trouble}): Riker keeps the last config it could read. Run Edit config to fix it.`,
            0,
            "error",
          );
          return;
        }
        const now = desk.config();
        if (Bun.deepEquals(was, now)) {
          return;
        }
        const restart = needsRestart(was, now, desk.configSections());
        showToast(
          restart.length > 0
            ? `Config saved. Restart Riker for all of it to apply: ${restart.join(", ")}`
            : "Config saved and in use",
          restart.length > 0 ? 8000 : 3000,
        );
      },
      riker.goHome,
    );
  }

  function editDraft(task: TaskRow): false | void {
    const pending = riker.pendingAction(task.id);
    if (!pending) {
      return false;
    }
    const ref = taskRef(task.id);
    const file = draftFile(ref);
    writeDraft(file, desk.drafts.text(pending.action));
    openEditor(file, `draft for ${ref}`, () => {
      const text = readDraft(file);
      if (text && desk.editDraft(task.id, text)) {
        showToast("Draft updated");
      }
    });
  }

  // The brief in $EDITOR, while the agent has not started from it yet. A
  // plan step's brief is its file, edited at any time: a running agent
  // hears what changed.
  function editBrief(task: TaskRow): false | void {
    const step = desk.stepBrief(task.id);
    if (!step && !desk.briefEditable(task.id)) {
      return false;
    }
    const ref = taskRef(task.id);
    const was = step ? step.text : task.summary.trim();
    const file = draftFile(ref, "brief");
    writeDraft(file, was ? `${was}\n` : "");
    openEditor(file, `${step ? "step brief" : "brief"} for ${ref}`, () => {
      const text = readDraft(file)?.trim();
      removeDraft(file);
      if (text === undefined || text === was) {
        return;
      }
      if (desk.editBrief(task.id, text)) {
        showToast(`${ref}: brief updated`);
      } else if (!text) {
        showToast("An empty brief was not saved", 3000, "error");
      }
    });
  }

  // A project's name, repos and docs in one file.
  function editProject(projectId: number): false | void {
    const text = desk.projectDoc(projectId);
    if (text === null) {
      return false;
    }
    const file = draftFile(`project-${projectId}`);
    writeDraft(file, text);
    openEditor(file, "project", () => {
      const next = readDraft(file);
      removeDraft(file);
      if (next === null) {
        return;
      }
      riker.spawn("editProject", () =>
        riker.run(desk.editProject(projectId, next)).then(
          (said) => {
            if (said) {
              showToast(said);
            }
          },
          (err) =>
            showToast(
              `Could not rename: ${err instanceof Error ? err.message : String(err)}`,
              4000,
              "error",
            ),
        ),
      );
    });
  }

  // The story in $EDITOR, every part's heading in it: saved, it is a new
  // version by the owner. A rewrite that does not read back keeps its file
  // and says where.
  function editStory(task: TaskRow): false | void {
    const ref = taskRef(task.id);
    const doc = desk.storyDoc(task.id, true);
    const file = draftFile(ref, "story");
    const head = `<!-- ${ref} story${doc ? `, as of ${doc.asOf}` : ""}. Each line under a heading is one item; save to keep it as a new version. -->`;
    const body = doc?.text ?? desk.storyTemplate();
    writeDraft(file, `${head}\n\n${body}\n`);
    openEditor(file, `story for ${ref}`, (code) => {
      const text = readDraft(file);
      if (code !== 0 || text === null) {
        removeDraft(file);
        return;
      }
      const said = desk.editStory(task.id, text);
      if (said.ok) {
        removeDraft(file);
      }
      showToast(
        said.ok ? said.text : `${said.text} (kept in ${file})`,
        said.ok ? 3000 : 8000,
        said.ok ? "info" : "error",
      );
    });
  }

  // The journal on a copy: the engine may write an entry while it is open,
  // so saving lays the edit over the file as it is then. One that touched
  // the same lines keeps its copy and says where.
  function editJournal(projectId: number): false | void {
    const found = desk.journal(projectId);
    if (!found) {
      return false;
    }
    const file = draftFile(`project-${projectId}`, "journal");
    writeDraft(file, found.text);
    openEditor(file, "journal", (code) => {
      const text = readDraft(file);
      if (code !== 0 || text === null) {
        removeDraft(file);
        return;
      }
      const said = desk.saveJournal(projectId, found.text, text);
      if (said.ok) {
        removeDraft(file);
      }
      showToast(
        said.ok ? said.text : `${said.text}; your copy is in ${file}`,
        said.ok ? 3000 : 10000,
        said.ok ? "info" : "error",
      );
    });
  }

  // The plan in $EDITOR, from the version it is at: a save over a rewrite
  // made meanwhile becomes a task to reconcile, never a lost edit.
  function editPlan(projectId: number): false | void {
    const plan = desk.plan(projectId);
    if (!plan) {
      return false;
    }
    const file = draftFile(`project-${projectId}`, "plan");
    writeDraft(file, plan.text);
    openEditor(file, "plan", (code) => {
      const text = readDraft(file);
      removeDraft(file);
      if (code !== 0 || text === null || text === plan.text) {
        return;
      }
      const wrote = desk.writePlan(projectId, text, "you", plan.version);
      if (!wrote) {
        return;
      }
      showToast(
        wrote.ok
          ? `Plan saved (version ${wrote.version.n})`
          : "why" in wrote
            ? wrote.why
            : `The plan changed while you edited: your copy is on ${taskRef(wrote.task.id)} to reconcile`,
        wrote.ok ? 3000 : 10000,
        wrote.ok ? "info" : "error",
      );
    });
  }

  // The chat box in $EDITOR. Save and quit sends; anything else sends
  // nothing and goes back to the box (readComposed says what it holds).
  function compose(
    task: TaskRow,
    initial: string,
    keep: (text: string) => void,
  ) {
    const ref = taskRef(task.id);
    const file = draftFile(ref, "message");
    writeDraft(file, initial);
    openEditor(file, `a message on ${ref}`, (code) => {
      const got = readComposed(file, initial, code);
      if ("send" in got) {
        riker.fork("say", desk.say(task.id, got.send));
        return;
      }
      keep(got.keep);
      setTimeout(() => setActivePane("input"), 0);
    });
  }

  return {
    openEditor,
    editConfig,
    editDraft,
    editBrief,
    editProject,
    editStory,
    editJournal,
    editPlan,
    compose,
    editorId: EDITOR_ID,
  };
}
