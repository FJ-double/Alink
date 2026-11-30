import { type Result as BetterResult } from "better-result";
export type WorkspaceMode = "checkout" | "worktree";
export type WorkspaceStatus = "active" | "inactive" | "pruned";
export type WorkspaceRecoveryKind = "head" | "stash";
declare const WorkspaceStoreError_base: import("better-result").TaggedErrorClass<"WorkspaceStoreError", {
    code: "WORKSPACE_STORE_ERROR";
    operation: string;
    workspaceId?: string;
    cause: unknown;
    message: string;
}>;
export declare class WorkspaceStoreError extends WorkspaceStoreError_base {
    constructor(operation: string, cause: unknown, workspaceId?: string);
}
export interface WorkspaceSession {
    id: string;
    root: string;
    status: WorkspaceStatus;
    mode: WorkspaceMode;
    sourceRoot?: string;
    baseRef?: string;
    baseSha?: string;
    recoveryKind?: WorkspaceRecoveryKind;
    managed: boolean;
    createdAt: string;
    lastUsedAt: string;
}
export interface WorkspaceConversationBinding {
    conversationScopeId: string;
    targetKey: string;
    workspaceSessionId: string;
    createdAt: string;
    lastUsedAt: string;
}
export interface WorkspaceStore {
    createSession(input: {
        id: string;
        root: string;
        mode?: WorkspaceMode;
        sourceRoot?: string;
        baseRef?: string;
        baseSha?: string;
        managed?: boolean;
    }): WorkspaceSession;
    getSession(id: string): WorkspaceSession | undefined;
    getSessionResult(id: string): BetterResult<WorkspaceSession | undefined, WorkspaceStoreError>;
    listStaleManagedWorktrees(before: Date): BetterResult<WorkspaceSession[], WorkspaceStoreError>;
    markSessionPruned(id: string, recoveryKind?: WorkspaceRecoveryKind): BetterResult<void, WorkspaceStoreError>;
    reactivateSession(id: string): BetterResult<boolean, WorkspaceStoreError>;
    touchSession(id: string): BetterResult<boolean, WorkspaceStoreError>;
    deleteSession(id: string): BetterResult<void, WorkspaceStoreError>;
    getConversationBinding(conversationScopeId: string, targetKey: string): WorkspaceConversationBinding | undefined;
    setConversationBinding(input: {
        conversationScopeId: string;
        targetKey: string;
        workspaceSessionId: string;
    }): WorkspaceConversationBinding;
    touchConversationBinding(conversationScopeId: string, targetKey: string): void;
    deleteConversationBinding(conversationScopeId: string, targetKey: string): void;
    close?(): void;
}
export declare class SqliteWorkspaceStore implements WorkspaceStore {
    private readonly database;
    constructor(stateDir: string);
    createSession(input: {
        id: string;
        root: string;
        mode?: WorkspaceMode;
        sourceRoot?: string;
        baseRef?: string;
        baseSha?: string;
        managed?: boolean;
    }): WorkspaceSession;
    getSession(id: string): WorkspaceSession | undefined;
    getSessionResult(id: string): BetterResult<WorkspaceSession | undefined, WorkspaceStoreError>;
    listStaleManagedWorktrees(before: Date): BetterResult<WorkspaceSession[], WorkspaceStoreError>;
    markSessionPruned(id: string, recoveryKind?: WorkspaceRecoveryKind): BetterResult<void, WorkspaceStoreError>;
    reactivateSession(id: string): BetterResult<boolean, WorkspaceStoreError>;
    touchSession(id: string): BetterResult<boolean, WorkspaceStoreError>;
    deleteSession(id: string): BetterResult<void, WorkspaceStoreError>;
    getConversationBinding(conversationScopeId: string, targetKey: string): WorkspaceConversationBinding | undefined;
    setConversationBinding(input: {
        conversationScopeId: string;
        targetKey: string;
        workspaceSessionId: string;
    }): WorkspaceConversationBinding;
    touchConversationBinding(conversationScopeId: string, targetKey: string): void;
    deleteConversationBinding(conversationScopeId: string, targetKey: string): void;
    close(): void;
}
export declare function createWorkspaceStore(stateDir: string): WorkspaceStore;
export declare function createWorkspaceStoreResult(stateDir: string): BetterResult<WorkspaceStore, WorkspaceStoreError>;
export declare function closeWorkspaceStoreResult(store: WorkspaceStore): BetterResult<void, WorkspaceStoreError>;
export {};
