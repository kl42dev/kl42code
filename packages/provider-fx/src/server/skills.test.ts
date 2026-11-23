import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { FxDriver } from "./driver.ts";
import { discoverFxSkills, FX_HOME_ROOTS, FX_WORKSPACE_ROOTS } from "./skills.ts";

describe("discoverFxSkills", () => {
  // fx 0.0.13 scans workspace roots from the workspace up to HOME, then
  // ~/.fx/skills, then home compatibility roots (src/builtins/skills.zig), and
  // lists ~/.fx/skills first, then workspace roots, then compatibility roots
  // in scan order (skillGroupRank in src/core/skills/skill_runtime.zig).
  it.effect("lists skills in fx's own order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The workspace sits under the fake HOME, so the upward walk stops there.
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-skills-home-" });
      const parent = path.join(home, "projects");
      const workspace = path.join(parent, "app");
      const writeSkill = (root: string, name: string) =>
        fileSystem
          .makeDirectory(path.join(root, name), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(root, name, "SKILL.md"),
                `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
              ),
            ),
          );
      yield* writeSkill(path.join(workspace, ".claude/skills"), "workspace-claude");
      yield* writeSkill(path.join(workspace, ".fx/skills"), "workspace-fx");
      yield* writeSkill(path.join(parent, ".agents/skills"), "parent-agents");
      yield* writeSkill(path.join(parent, "skills"), "parent-shared");
      yield* writeSkill(path.join(home, ".claude/skills"), "home-claude");
      yield* writeSkill(path.join(home, ".fx/skills"), "home-fx");
      // HOME is not a workspace ancestor, and ~/skills is no fx root.
      yield* writeSkill(path.join(home, "skills"), "home-shared");

      const skills = yield* discoverFxSkills({ cwd: workspace, environment: { HOME: home } });
      const advertised = FxDriver.getStaticCapabilities?.(FxDriver.defaultConfig())?.skills;
      assert.deepEqual(
        advertised?.projectRoots,
        FX_WORKSPACE_ROOTS.map((root) => root.relative),
      );
      assert.deepEqual(
        advertised?.personalRoots,
        FX_HOME_ROOTS.map((root) => `~/${root.relative}`),
      );

      assert.deepEqual(
        skills.map((skill) => skill.name),
        [
          "home-fx",
          "workspace-fx",
          "parent-shared",
          "workspace-claude",
          "parent-agents",
          "home-claude",
        ],
      );

      yield* writeSkill(path.join(workspace, ".fx/skills"), "home-claude");
      const personal = yield* discoverFxSkills({ environment: { HOME: home } });
      const realHome = yield* fileSystem.realPath(home);
      assert.deepEqual(
        personal.map(({ name, path: file }) => [name, file]),
        [
          ["home-fx", path.join(realHome, ".fx/skills/home-fx/SKILL.md")],
          ["home-claude", path.join(realHome, ".claude/skills/home-claude/SKILL.md")],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // For `$review` with two skills of exactly that name, fx's model loads the
  // first in scan order, so only that one is offered; `Review` is a separate
  // skill `$Review` loads. fx skips a SKILL.md whose frontmatter has no name
  // or never closes, and a symlinked folder in its managed ~/.fx/skills.
  it.effect("offers the skill fx loads for each name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-skills-home-" });
      const workspace = path.join(home, "app");
      const writeSkillFile = (folder: string, contents: string) =>
        fileSystem
          .makeDirectory(folder, { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(path.join(folder, "SKILL.md"), contents)),
          );
      yield* writeSkillFile(
        path.join(workspace, ".fx/skills/review"),
        "---\nname: review\n---\nBody.\n",
      );
      yield* writeSkillFile(path.join(home, ".claude/skills/review"), "---\nname: Review\n---\n");
      yield* writeSkillFile(path.join(home, ".fx/skills/plain"), "No frontmatter.\n");
      yield* writeSkillFile(
        path.join(home, ".fx/skills/unnamed"),
        "---\ndescription: Missing name\n---\n",
      );
      yield* writeSkillFile(path.join(home, ".fx/skills/unclosed"), "---\nname: unclosed\n");
      // A continued plain value is fx's `unsupported_multiline`, and fx trims
      // only spaces and tabs, so a trailing vertical tab is a control byte:
      // both these `review`s are invalid and the valid ones stay the only two.
      yield* writeSkillFile(
        path.join(home, ".codex/skills/review"),
        "---\nname: review\u000b\n---\n",
      );
      yield* writeSkillFile(
        path.join(home, ".agents/skills/review"),
        "---\nname: review\ndescription: first line\n  second line\n---\n",
      );
      // fx sees no frontmatter after a byte-order mark, so this one is
      // `bom-folder`, not `bom-name`, and its body may run past 1 MB.
      yield* fileSystem.makeDirectory(path.join(home, ".fx/skills/bom-folder"), {
        recursive: true,
      });
      yield* fileSystem.writeFile(
        path.join(home, ".fx/skills/bom-folder/SKILL.md"),
        new Uint8Array([
          0xef,
          0xbb,
          0xbf,
          ...new TextEncoder().encode(`---\nname: bom-name\n---\n${"x".repeat(1_100_000)}`),
        ]),
      );
      // A literal U+FFFD is valid text to fx; an invalid UTF-8 byte is not.
      yield* writeSkillFile(
        path.join(home, ".fx/skills/replacement"),
        "---\nname: replacement\ndescription: Replace \ufffd in imported text.\n---\n",
      );
      yield* fileSystem.makeDirectory(path.join(home, ".fx/skills/bad-bytes"), { recursive: true });
      yield* fileSystem.writeFile(
        path.join(home, ".fx/skills/bad-bytes/SKILL.md"),
        new Uint8Array([
          ...new TextEncoder().encode("---\nname: bad"),
          0xff,
          0x0a,
          0x2d,
          0x2d,
          0x2d,
          0x0a,
        ]),
      );
      // fx folds only ASCII case, so these two are distinct.
      yield* writeSkillFile(
        path.join(home, ".fx/skills/accent-upper"),
        "---\nname: \u00c9t\u00e9\n---\n",
      );
      yield* writeSkillFile(
        path.join(home, ".fx/skills/accent-lower"),
        "---\nname: \u00e9t\u00e9\n---\n",
      );
      yield* writeSkillFile(path.join(home, "library/linked"), "---\nname: linked\n---\n");
      yield* fileSystem.symlink(
        path.join(home, "library/linked"),
        path.join(home, ".fx/skills/linked"),
      );
      yield* fileSystem.makeDirectory(path.join(home, ".fx/skills/linked-file"));
      yield* fileSystem.symlink(
        path.join(home, "library/linked/SKILL.md"),
        path.join(home, ".fx/skills/linked-file/SKILL.md"),
      );

      const skills = yield* discoverFxSkills({ cwd: workspace, environment: { HOME: home } });
      const realHome = yield* fileSystem.realPath(home);
      const realWorkspace = yield* fileSystem.realPath(workspace);

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.path]),
        [
          ["été", path.join(realHome, ".fx/skills/accent-lower/SKILL.md")],
          ["Été", path.join(realHome, ".fx/skills/accent-upper/SKILL.md")],
          ["bom-folder", path.join(realHome, ".fx/skills/bom-folder/SKILL.md")],
          ["plain", path.join(realHome, ".fx/skills/plain/SKILL.md")],
          ["replacement", path.join(realHome, ".fx/skills/replacement/SKILL.md")],
          ["review", path.join(realWorkspace, ".fx/skills/review/SKILL.md")],
          ["Review", path.join(realHome, ".claude/skills/review/SKILL.md")],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Nix home-manager and dotfile setups link ~/.fx/skills; fx then loads
  // nothing from it, while the compatibility roots still count.
  it.effect(
    "lists nothing from a linked ~/.fx/skills even through a symlinked HOME and missing cwd",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-fx-skills-home-",
        });
        const home = path.join(tempRoot, "real-home");
        const linkedHome = path.join(tempRoot, "linked-home");
        yield* fileSystem.makeDirectory(home);
        yield* fileSystem.symlink(home, linkedHome);
        for (const [root, name] of [
          ["dotfiles/fx-skills", "managed"],
          [".claude/skills", "compat"],
          // ~/skills is not an fx home root and must not be scanned as a workspace ancestor.
          ["skills", "home-shared"],
        ] as const) {
          yield* fileSystem.makeDirectory(path.join(home, root, name), { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(home, root, name, "SKILL.md"),
            `---\nname: ${name}\n---\n`,
          );
        }
        yield* fileSystem.makeDirectory(path.join(home, ".fx"));
        yield* fileSystem.symlink(
          path.join(home, "dotfiles/fx-skills"),
          path.join(home, ".fx/skills"),
        );

        for (const candidateHome of [home, linkedHome]) {
          const skills = yield* discoverFxSkills({
            cwd: path.join(candidateHome, "missing-app", "nested"),
            environment: { HOME: candidateHome },
          });

          assert.deepEqual(
            skills.map((skill) => skill.name),
            ["compat"],
          );
        }

        // A cwd below a link to a regular file is not a directory anywhere: nothing beside that file is a workspace.
        const outside = path.join(tempRoot, "outside");
        yield* fileSystem.makeDirectory(path.join(outside, ".claude/skills/external"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(outside, ".claude/skills/external/SKILL.md"),
          "---\nname: external\n---\n",
        );
        yield* fileSystem.writeFileString(path.join(outside, "plain-file"), "");
        yield* fileSystem.symlink(path.join(outside, "plain-file"), path.join(home, "file-link"));
        const belowFileLink = yield* discoverFxSkills({
          cwd: path.join(home, "file-link", "missing"),
          environment: { HOME: home },
        });
        assert.deepEqual(
          belowFileLink.map((skill) => skill.name),
          ["compat"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
