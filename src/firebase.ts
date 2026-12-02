import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  User,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  ChatMessage,
  ConversationThread,
  CustomFunctionToolDef,
  FontPresetId,
  InstructionProfile,
  ModelChoiceId,
  RetentionMode,
} from './types/chat';
import { studioLogger } from './utils/studioLogger';

export function isBluxliMeEmail(email?: string | null): boolean {
  if (!email) return false;
  return /^[^@]+@([a-z0-9-]+\.)*bluxli\.me$/i.test(email.trim());
}

export function isAccountAccessAllowed(user: User | null): boolean {
  if (!user) return false;
  return Boolean(user.emailVerified || isBluxliMeEmail(user.email));
}

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export interface UserAccountProfile {
  uid: string;
  displayName: string;
  email: string;
  photoURL?: string;
  emailVerified: boolean;
  fontPreset?: FontPresetId;
  defaultPureCode?: boolean;
}

export async function signInWithGooglePopup(): Promise<UserAccountProfile> {
  const cred = await signInWithPopup(auth, googleProvider);
  const user = cred.user;
  if (isAccountAccessAllowed(user)) {
    await ensureUserProfileDoc(user);
    studioLogger.success('Auth', `Signed in via Google as ${user.email || user.uid}`);
  }
  return {
    uid: user.uid,
    displayName: user.displayName || user.email?.split('@')[0] || 'Folio User',
    email: user.email || '',
    photoURL: user.photoURL || undefined,
    emailVerified: isAccountAccessAllowed(user),
  };
}

export async function signInWithEmailPassword(
  email: string,
  password: string
): Promise<{ user: User; requiresVerification: boolean }> {
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  const user = cred.user;
  const allowed = isAccountAccessAllowed(user);
  if (allowed) {
    await ensureUserProfileDoc(user);
    studioLogger.success(
      'Auth',
      isBluxliMeEmail(user.email)
        ? `Signed in @bluxli.me owner account (${user.email}) — password verified.`
        : `Signed in verified account (${user.email}).`
    );
  } else {
    studioLogger.warn(
      'Auth',
      `Signed in ${user.email}, awaiting email verification (non-bluxli.me domain).`
    );
  }
  return { user, requiresVerification: !allowed };
}

export async function signUpWithEmailPassword(
  email: string,
  password: string,
  displayName?: string
): Promise<{ user: User; requiresVerification: boolean }> {
  const cleanEmail = email.trim();
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  const user = cred.user;
  if (displayName?.trim()) {
    await updateProfile(user, { displayName: displayName.trim().slice(0, 120) });
  }
  const isOwnerDomain = isBluxliMeEmail(cleanEmail);
  if (isOwnerDomain) {
    await ensureUserProfileDoc(user);
    studioLogger.success('Auth', `Registered @bluxli.me owner account (${cleanEmail}) — email verification skipped.`);
    return { user, requiresVerification: false };
  }
  await sendEmailVerification(user);
  studioLogger.warn('Auth', `Registered ${cleanEmail} — verification link sent.`);
  return { user, requiresVerification: true };
}

export async function resendAccountVerification(user: User): Promise<void> {
  await sendEmailVerification(user);
  studioLogger.log('Auth', `Re-sent verification email to ${user.email || 'account'}.`);
}

export async function refreshCurrentUser(): Promise<User | null> {
  if (!auth.currentUser) return null;
  await reload(auth.currentUser);
  return auth.currentUser;
}

export async function signOutAccount(): Promise<void> {
  await signOut(auth);
  studioLogger.log('Auth', 'Signed out of Folio account.');
}

export function subscribeAuthUser(
  callback: (user: User | null) => void
): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function ensureUserProfileDoc(
  user: User,
  prefs?: { fontPreset?: FontPresetId; defaultPureCode?: boolean }
): Promise<void> {
  if (!isAccountAccessAllowed(user)) return;
  const userPath = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    const displayName = (
      user.displayName ||
      user.email?.split('@')[0] ||
      'Folio User'
    ).slice(0, 120);
    const email = (user.email || `${user.uid}@folio.local`).slice(0, 254);

    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email,
        displayName,
        ...(user.photoURL ? { photoURL: user.photoURL.slice(0, 1024) } : {}),
        ...(prefs?.fontPreset ? { fontPreset: prefs.fontPreset } : {}),
        ...(typeof prefs?.defaultPureCode === 'boolean'
          ? { defaultPureCode: prefs.defaultPureCode }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (prefs) {
      await updateDoc(ref, {
        ...(prefs.fontPreset ? { fontPreset: prefs.fontPreset } : {}),
        ...(typeof prefs.defaultPureCode === 'boolean'
          ? { defaultPureCode: prefs.defaultPureCode }
          : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function fetchUserPreferences(
  uid: string
): Promise<{ fontPreset?: FontPresetId; defaultPureCode?: boolean } | null> {
  const userPath = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      fontPreset: data.fontPreset as FontPresetId | undefined,
      defaultPureCode:
        typeof data.defaultPureCode === 'boolean'
          ? data.defaultPureCode
          : undefined,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, userPath);
  }
}

export function subscribeCustomInstructions(
  uid: string,
  onData: (items: InstructionProfile[]) => void,
  onError?: (err: Error) => void
): () => void {
  const colPath = `users/${uid}/instructions`;
  const q = query(
    collection(db, colPath),
    where('ownerId', '==', uid),
    orderBy('updatedAt', 'desc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items: InstructionProfile[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: String(data.name || 'Untitled'),
          instruction: String(data.instruction || ''),
          createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
          updatedAt: data.updatedAt?.toMillis?.() ?? Date.now(),
        };
      });
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, colPath);
      } catch (wrapped) {
        onError?.(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function saveCustomInstruction(
  uid: string,
  profile: { id: string; name: string; instruction: string },
  isNew: boolean
): Promise<void> {
  const safeId = profile.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const path = `users/${uid}/instructions/${safeId}`;
  const ref = doc(db, 'users', uid, 'instructions', safeId);
  try {
    if (isNew) {
      await setDoc(ref, {
        id: safeId,
        ownerId: uid,
        name: profile.name.trim().slice(0, 120) || 'Custom Instruction',
        instruction: profile.instruction.trim().slice(0, 16000),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: profile.name.trim().slice(0, 120) || 'Custom Instruction',
        instruction: profile.instruction.trim().slice(0, 16000),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      isNew ? OperationType.CREATE : OperationType.UPDATE,
      path
    );
  }
}

export async function deleteCustomInstruction(
  uid: string,
  id: string
): Promise<void> {
  const path = `users/${uid}/instructions/${id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'instructions', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeCustomTools(
  uid: string,
  onData: (items: CustomFunctionToolDef[]) => void,
  onError?: (err: Error) => void
): () => void {
  const colPath = `users/${uid}/tools`;
  const q = query(
    collection(db, colPath),
    where('ownerId', '==', uid),
    orderBy('updatedAt', 'desc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items: CustomFunctionToolDef[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: String(data.name || ''),
          description: String(data.description || ''),
          parametersJson: String(data.parametersJson || '{}'),
          handlerCode: String(data.handlerCode || 'return { ok: true, args };'),
          enabled: Boolean(data.enabled),
          createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
          updatedAt: data.updatedAt?.toMillis?.() ?? Date.now(),
        };
      });
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, colPath);
      } catch (wrapped) {
        onError?.(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function saveCustomTool(
  uid: string,
  tool: Omit<CustomFunctionToolDef, 'createdAt' | 'updatedAt'>,
  isNew: boolean
): Promise<void> {
  const safeId = tool.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const path = `users/${uid}/tools/${safeId}`;
  const ref = doc(db, 'users', uid, 'tools', safeId);
  try {
    if (isNew) {
      await setDoc(ref, {
        id: safeId,
        ownerId: uid,
        name: tool.name.trim().slice(0, 64),
        description: tool.description.trim().slice(0, 512),
        parametersJson: tool.parametersJson.slice(0, 8000),
        handlerCode: tool.handlerCode.slice(0, 16000),
        enabled: Boolean(tool.enabled),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: tool.name.trim().slice(0, 64),
        description: tool.description.trim().slice(0, 512),
        parametersJson: tool.parametersJson.slice(0, 8000),
        handlerCode: tool.handlerCode.slice(0, 16000),
        enabled: Boolean(tool.enabled),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      isNew ? OperationType.CREATE : OperationType.UPDATE,
      path
    );
  }
}

export async function deleteCustomTool(uid: string, id: string): Promise<void> {
  const path = `users/${uid}/tools/${id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'tools', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface FirestoreStoredFileRecord {
  id: string;
  threadId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  isText: boolean;
  workspacePath?: string;
  summary?: string;
}

export async function saveStoredFileToFirestore(
  uid: string,
  record: FirestoreStoredFileRecord
): Promise<void> {
  const safeId = record.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const safeThreadId = record.threadId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'global';
  const path = `users/${uid}/files/${safeId}`;
  const ref = doc(db, 'users', uid, 'files', safeId);
  try {
    const snap = await getDoc(ref);
    const payload = {
      id: safeId,
      ownerId: uid,
      threadId: safeThreadId,
      name: (record.name || 'file').slice(0, 256),
      mimeType: (record.mimeType || 'application/octet-stream').slice(0, 128),
      sizeBytes: Math.max(0, Math.min(209_715_200, Math.floor(record.sizeBytes || 0))),
      sha256: (record.sha256 || '0000000000000000').slice(0, 128),
      isText: Boolean(record.isText),
      ...(record.workspacePath ? { workspacePath: record.workspacePath.slice(0, 512) } : {}),
      ...(record.summary ? { summary: record.summary.slice(0, 4000) } : {}),
    };
    if (!snap.exists()) {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        threadId: payload.threadId,
        name: payload.name,
        mimeType: payload.mimeType,
        sizeBytes: payload.sizeBytes,
        isText: payload.isText,
        ...(payload.workspacePath ? { workspacePath: payload.workspacePath } : {}),
        ...(payload.summary ? { summary: payload.summary } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export interface FirestoreArchivedMemoryChunk {
  id: string;
  threadId: string;
  turnStart: number;
  turnEnd: number;
  digest: string;
  keywords: string;
  tokenEstimate: number;
}

export async function saveArchivedMemoryToFirestore(
  uid: string,
  chunk: FirestoreArchivedMemoryChunk
): Promise<void> {
  const safeId = chunk.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const safeThreadId = chunk.threadId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'thread';
  const path = `users/${uid}/memory/${safeId}`;
  const ref = doc(db, 'users', uid, 'memory', safeId);
  try {
    const snap = await getDoc(ref);
    const turnStart = Math.max(0, Math.floor(chunk.turnStart));
    const turnEnd = Math.max(turnStart, Math.floor(chunk.turnEnd));
    const digest = (chunk.digest || 'Archived turn').slice(0, 32000);
    const keywords = (chunk.keywords || '').slice(0, 1000);
    const tokenEstimate = Math.max(0, Math.floor(chunk.tokenEstimate || 0));

    if (!snap.exists()) {
      await setDoc(ref, {
        id: safeId,
        ownerId: uid,
        threadId: safeThreadId,
        turnStart,
        turnEnd,
        digest,
        keywords,
        tokenEstimate,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        turnEnd,
        digest,
        keywords,
        tokenEstimate,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function sanitizeMessagesForFirestore(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const recent = messages.slice(-160);
  const compact = recent.map((m) => {
    const out: Record<string, unknown> = {
      id: (m.id || '').slice(0, 128),
      role: m.role === 'model' ? 'model' : 'user',
      text: (m.text || '').slice(0, 24000),
      createdAt: Math.max(0, Math.floor(m.createdAt || Date.now())),
    };
    if (typeof m.thoughts === 'string' && m.thoughts) {
      out.thoughts = m.thoughts.slice(0, 8000);
    }
    if (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs)) {
      out.durationMs = Math.max(0, Math.floor(m.durationMs));
    }
    if (m.modelId) out.modelId = m.modelId;
    if (m.fallbackFrom) out.fallbackFrom = m.fallbackFrom;
    if (typeof m.error === 'string' && m.error) out.error = m.error.slice(0, 1000);
    if (typeof m.pinned === 'boolean') out.pinned = m.pinned;
    if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      out.toolCalls = m.toolCalls.slice(0, 25).map((tc) => ({
        id: String(tc.id || '').slice(0, 128),
        name: String(tc.name || '').slice(0, 64),
        status: tc.status,
        ...(typeof tc.durationMs === 'number' ? { durationMs: Math.floor(tc.durationMs) } : {}),
      }));
    }
    if (Array.isArray(m.attachments) && m.attachments.length > 0) {
      out.attachments = m.attachments.slice(0, 12).map((a) => {
        const refObj: Record<string, unknown> = {
          id: String(a.id || '').slice(0, 128),
          name: String(a.name || 'file').slice(0, 256),
          mimeType: String(a.mimeType || 'application/octet-stream').slice(0, 128),
          size: Math.max(0, Math.floor(a.size || 0)),
          isText: Boolean(a.isText),
        };
        if (a.dbFileId) refObj.dbFileId = String(a.dbFileId).slice(0, 128);
        if (a.sha256) refObj.sha256 = String(a.sha256).slice(0, 128);
        if (a.storage) refObj.storage = a.storage;
        if (a.workspacePath) refObj.workspacePath = String(a.workspacePath).slice(0, 512);
        if (a.source) refObj.source = a.source;
        if (a.linkUrl) refObj.linkUrl = String(a.linkUrl).slice(0, 1024);
        if (typeof a.videoDurationSec === 'number') refObj.videoDurationSec = a.videoDurationSec;
        if (typeof a.videoFrameCount === 'number') refObj.videoFrameCount = a.videoFrameCount;
        if (a.dbFileId && !a.isText) {
          refObj.previewUrl = `/api/db/files/${encodeURIComponent(a.dbFileId)}/content`;
        }
        return refObj;
      });
    }
    return out;
  });

  // Ensure total message array size fits comfortably under Firestore's 1 MiB document limit
  while (compact.length > 4 && JSON.stringify(compact).length > 680_000) {
    compact.shift();
  }
  return compact;
}

export function subscribeUserThreads(
  uid: string,
  onData: (threads: Array<Partial<ConversationThread> & { id: string; createdAt: number; updatedAt: number }>) => void,
  onError?: (err: Error) => void
): () => void {
  const colPath = `users/${uid}/threads`;
  const q = query(collection(db, colPath), where('ownerId', '==', uid));
  return onSnapshot(
    q,
    (snapshot) => {
      const now = Date.now();
      const threads = snapshot.docs
        .map((d) => {
          const data = d.data();
          const createdAtMs =
            typeof data.createdAtMs === 'number'
              ? data.createdAtMs
              : data.createdAt?.toMillis?.() ?? now;
          const updatedAtMs =
            typeof data.updatedAtMs === 'number'
              ? data.updatedAtMs
              : data.updatedAt?.toMillis?.() ?? now;
          return {
            id: d.id,
            title: String(data.title || 'New chat'),
            modelId: (typeof data.modelId === 'string' ? data.modelId : 'auto') as ModelChoiceId,
            retention: (typeof data.retention === 'string' ? data.retention : 'permanent') as RetentionMode,
            systemInstruction:
              typeof data.systemInstruction === 'string' ? data.systemInstruction : undefined,
            groupName: typeof data.groupName === 'string' ? data.groupName : undefined,
            autoFallback:
              typeof data.autoFallback === 'boolean' ? data.autoFallback : true,
            immersivePureCode:
              typeof data.immersivePureCode === 'boolean' ? data.immersivePureCode : false,
            expiresAt: typeof data.expiresAtMs === 'number' ? data.expiresAtMs : undefined,
            messages: Array.isArray(data.messages) ? (data.messages as ChatMessage[]) : [],
            createdAt: createdAtMs,
            updatedAt: updatedAtMs,
          };
        })
        .filter((t) => !t.expiresAt || t.expiresAt > now)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      onData(threads);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, colPath);
      } catch (wrapped) {
        onError?.(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function saveThreadToFirestore(
  uid: string,
  thread: ConversationThread
): Promise<void> {
  if (thread.incognito || thread.retention === 'session') return;
  const safeId = thread.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  if (!safeId) return;
  const docPath = `users/${uid}/threads/${safeId}`;
  const ref = doc(db, 'users', uid, 'threads', safeId);

  const retention: Exclude<RetentionMode, 'session'> =
    thread.retention === '5m' || thread.retention === '1h' || thread.retention === '24h'
      ? thread.retention
      : 'permanent';

  const now = Date.now();
  const createdAtMs = Math.max(0, Math.floor(thread.createdAt || now));
  const updatedAtMs = Math.max(createdAtMs, Math.floor(thread.updatedAt || now));
  const messages = sanitizeMessagesForFirestore(thread.messages || []);

  const commonFields: Record<string, unknown> = {
    title: (thread.title || 'New chat').trim().slice(0, 200) || 'New chat',
    modelId: (thread.modelId || 'auto').slice(0, 64),
    retention,
    updatedAtMs,
    messages,
    ...(typeof thread.systemInstruction === 'string'
      ? { systemInstruction: thread.systemInstruction.slice(0, 16000) }
      : {}),
    ...(typeof thread.groupName === 'string' && thread.groupName.trim()
      ? { groupName: thread.groupName.trim().slice(0, 120) }
      : {}),
    ...(typeof thread.autoFallback === 'boolean' ? { autoFallback: thread.autoFallback } : {}),
    ...(typeof thread.immersivePureCode === 'boolean'
      ? { immersivePureCode: thread.immersivePureCode }
      : {}),
    ...(typeof thread.expiresAt === 'number' && Number.isFinite(thread.expiresAt)
      ? { expiresAtMs: Math.max(0, Math.floor(thread.expiresAt)) }
      : {}),
  };

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: safeId,
        ownerId: uid,
        createdAtMs,
        ...commonFields,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        ...commonFields,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function deleteThreadFromFirestore(
  uid: string,
  threadId: string
): Promise<void> {
  const safeId = threadId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  if (!safeId) return;
  const docPath = `users/${uid}/threads/${safeId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'threads', safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, docPath);
  }
}


