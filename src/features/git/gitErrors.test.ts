import { test } from "node:test";
import assert from "node:assert/strict";
import { gitErrorCode, gitErrorText } from "./gitErrors";

const t = (key: string) => "<" + key + ">";

test("coded git errors map to localized copy", () => {
  assert.equal(gitErrorCode("GIT_TRASH: Cannot move to the Trash (denied)"), "GIT_TRASH");
  assert.equal(gitErrorText("GIT_TRASH: Cannot move to the Trash (denied)", t as never), "<git.err.trash>");
  assert.equal(gitErrorText(new Error("GIT_NOTHING_STAGED: nothing"), t as never), "<git.commitNoStaged>");
});

test("uncoded or unknown errors keep their detail behind the generic prefix", () => {
  assert.equal(gitErrorCode("Paths must stay inside the workspace"), null);
  assert.equal(gitErrorText("Paths must stay inside the workspace", t as never), "<git.writeError> · Paths must stay inside the workspace");
  assert.equal(gitErrorText("GIT_NEW_THING: detail", t as never), "<git.writeError> · detail");
});
