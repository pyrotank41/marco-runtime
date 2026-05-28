// Skill tools.
//
// Skills are reusable instruction blocks the agent loads on demand. A skill
// is either:
//   - a directory `skills/<name>/` with `SKILL.md` inside (preferred — can
//     ship supporting files like reference.md, scripts/, assets/), OR
//   - a flat `skills/<name>.md` file (simple subset, single-file rules)
//
// Two-tier discovery: list_skills returns names only (cheap; agent sees what
// exists without paying for every body in context). load_skill fetches the
// full SKILL.md body plus the directory path so the agent can read
// supporting files via read_file or run scripts via exec.

import { toolFromZod, z } from "marco-agent";
import type { Tool } from "marco-agent";
import type { SandboxHandle, AgentImage } from "../types.js";
import { listSkillNames, loadSkill } from "../workspace/documents.js";

export function createSkillTools(opts: {
  provider: AgentImage;
  ensure: () => Promise<SandboxHandle>;
}): Tool[] {
  const { provider, ensure } = opts;

  const listSkills = toolFromZod({
    name: "list_skills",
    description:
      "List names of skills available in this workspace. Each skill is either a directory at skills/<name>/ with SKILL.md inside (which can ship supporting files) or a flat <name>.md file. Returns a JSON array of skill names. Call load_skill with a name to fetch the instructions.",
    schema: z.object({}),
    handler: async (_input, ctx) => {
      const handle = await ensure();
      const names = await listSkillNames(provider, handle, ctx.abortSignal);
      return JSON.stringify({ skills: names });
    },
  });

  const loadSkillTool = toolFromZod({
    name: "load_skill",
    description:
      "Load a workspace skill by name. Returns the SKILL.md body plus (for directory-form skills) the skill's directory path so you can read supporting files via read_file (e.g. `skills/<name>/reference.md`, `skills/<name>/scripts/foo.py`). Read the body carefully and follow the steps using whatever other tools the workspace exposes (read_file, write_file, exec, etc.). If the skill is missing, respond honestly that it isn't installed.",
    schema: z.object({
      name: z
        .string()
        .describe(
          "Skill name (directory name for directory-form skills, or filename without .md for flat skills), e.g. 'review-pr' or 'ship'.",
        ),
    }),
    handler: async ({ name }, ctx) => {
      const handle = await ensure();
      const skill = await loadSkill(provider, handle, name, ctx.abortSignal);
      if (skill === null) {
        return JSON.stringify({
          ok: false,
          name,
          message: `skill '${name}' not found in this workspace`,
        });
      }
      return JSON.stringify({ ok: true, name, dir: skill.dir, body: skill.body });
    },
  });

  return [listSkills, loadSkillTool];
}
