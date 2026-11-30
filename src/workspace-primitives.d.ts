export interface Skill {
    name: string;
    description: string;
    filePath: string;
    baseDir: string;
    source: string;
    disableModelInvocation: boolean;
}
interface Diagnostic {
    type: string;
    message: string;
    path: string;
    collision?: {
        resourceType: string;
        name: string;
    };
}
export interface LoadSkillsResult {
    skills: Skill[];
    diagnostics: Diagnostic[];
}
export declare function loadSkillsFromDir({ dir, source }: {
    dir: string;
    source: string;
}): LoadSkillsResult;
export declare function loadSkills({ skillPaths }: {
    cwd: string;
    agentDir: string;
    skillPaths: string[];
    includeDefaults: boolean;
}): LoadSkillsResult;
export declare function loadProjectContextFiles({ cwd, agentDir }: {
    cwd: string;
    agentDir: string;
}): Array<{
    path: string;
    content: string;
}>;
export {};
