import { zh as core } from "./core";
import { zh as explorer } from "./explorer";
import { zh as code } from "./code";
import { zh as markdown } from "./markdown";
import { zh as git } from "./git";
import { zh as search } from "./search";
import { zh as notebook } from "./notebook";
import type { en } from "../en";

export const zh: Record<keyof typeof en, string> = {
  ...core,
  ...explorer,
  ...code,
  ...markdown,
  ...git,
  ...search,
  ...notebook,
};
