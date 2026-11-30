import { type Skill, type LoadSkillsResult } from "./workspace-primitives.js";
import type { ServerConfig } from "./config.js";
export interface LoadedSkills {
    skills: Skill[];
    diagnostics: LoadSkillsResult["diagnostics"];
}
export interface SkillReadResolution {
    absolutePath: string;
    skill: Skill;
}
export declare function effectiveSkillPaths(config: ServerConfig, cwd: string): string[];
export declare function loadWorkspaceSkills(config: ServerConfig, cwd: string): LoadedSkills;
export declare function resolveSkillReadPath(skills: Skill[], inputPath: string): SkillReadResolution | undefined;
export declare function formatPathForPrompt(path: string): string;
