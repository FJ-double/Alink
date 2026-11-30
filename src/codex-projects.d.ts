export declare const PROJECT_PROTOCOL = "codex-app-server-projects/0.153.4";
export declare const VERIFIED_DESKTOP_VERSIONS: readonly ["0.153.4", "0.154.0-alpha.6.2", "0.155.0-alpha.9.2", "0.159.2"];
export declare function verifiedDesktopVersion(output: string): boolean;
export type ProjectMethod = "project/list" | "project/create" | "project/read" | "thread/read" | "thread/metadata/update" | "thread/start" | "thread/name/set";
export interface ProjectControl {
    home: string;
    command: string;
    request(method: ProjectMethod, params: unknown): Promise<unknown>;
    close(): Promise<void>;
}
export interface ProjectReceipt {
    protocol: string;
    status: "persisted_registration" | "partial" | "not_applicable";
    roots: string[];
    createdDirectories: string[];
    projectId?: string;
    clientProjectId?: string;
    clientRegistration?: "verified" | "missing_or_unverified";
    clientCreation?: "existing" | "requested_and_verified";
    reused?: boolean;
    provider?: {
        home: string;
        command: string;
        homeMatched: boolean;
    };
    before?: {
        projectId: string | null;
        threads: {
            id: string;
            cwd: string;
            projectId: string | null;
        }[];
    };
    after?: {
        projectId: string;
        roots: string[];
        threads: {
            id: string;
            cwd: string;
            projectId: string | null;
        }[];
    };
    uiStatus: "unverified";
    action?: string;
    code?: string;
}
export declare function projectPathKey(path: string): string;
export declare function normalizeProjectPath(path: string): string;
/** Validate both lexical and real parents BEFORE creating anything. Never expand allowed roots. */
export declare function prepareProjectRoots(paths: string[], allowedRoots: string[], create?: boolean): Promise<{
    roots: string[];
    createdDirectories: string[];
}>;
/** Server owns transactions and idempotency. Never write its database or global state directly. */
export declare function registerProject(client: ProjectControl, input: {
    roots: string[];
    expectedHome: string;
    threadIds?: string[];
    desktopCatalog?: {
        clientProjectId: string;
        projectId: string;
        threadIds: string[];
    };
}): Promise<ProjectReceipt>;
export declare function desktopHome(env?: NodeJS.ProcessEnv): string;
export declare function hasDesktop(env?: NodeJS.ProcessEnv): boolean;
/** Only a verified Desktop binary is used; PATH may contain an older unrelated CLI. */
export declare function connectDesktopProjects(env?: NodeJS.ProcessEnv): Promise<ProjectControl>;
export declare function ensureDesktopProject(roots: string[], threadIds?: string[], env?: NodeJS.ProcessEnv): Promise<ProjectReceipt>;
