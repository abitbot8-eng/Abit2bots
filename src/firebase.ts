import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  browserLocalPersistence,
  setPersistence,
  signInWithCredential,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Ignore persistence fallback errors in private browsing
});

export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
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
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

export function extractFirebaseEmail(user: User): string {
  return (
    user.email ||
    user.providerData?.find((p) => Boolean(p?.email))?.email ||
    `${user.uid}@firebase.user`
  );
}

const pendingProfileSyncs = new Map<string, Promise<void>>();

export async function syncUserProfileToFirestore(user: User): Promise<void> {
  const existingSync = pendingProfileSyncs.get(user.uid);
  if (existingSync) {
    return existingSync;
  }

  const syncPromise = (async () => {
    const path = `users/${user.uid}`;
    const ref = doc(db, 'users', user.uid);
    const provider =
      user.providerData.some((p) => p.providerId === 'google.com') ? 'google' : 'password';
    const email = extractFirebaseEmail(user).trim().slice(0, 180);
    const displayName = (
      user.displayName?.trim() ||
      email.split('@')[0] ||
      'Guild Operator'
    ).slice(0, 100);
    const photoURL = user.photoURL ? user.photoURL.slice(0, 500) : undefined;

    let snap;
    try {
      snap = await getDoc(ref);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, path);
    }

    if (!snap.exists()) {
      const payload: Record<string, unknown> = {
        uid: user.uid,
        displayName,
        email,
        provider,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (photoURL) {
        payload.photoURL = photoURL;
      }
      try {
        await setDoc(ref, payload);
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, path);
      }
      return;
    }

    const existingData = snap.data();
    const isUnchanged =
      existingData.uid === user.uid &&
      existingData.displayName === displayName &&
      existingData.email === email &&
      existingData.provider === provider &&
      (existingData.photoURL ?? undefined) === photoURL &&
      Boolean(existingData.createdAt);

    if (isUnchanged) {
      return;
    }

    const updatePayload: Record<string, unknown> = {
      displayName,
      email,
      provider,
      updatedAt: serverTimestamp(),
    };
    if (photoURL) {
      updatePayload.photoURL = photoURL;
    }
    try {
      await updateDoc(ref, updatePayload);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  })();

  pendingProfileSyncs.set(user.uid, syncPromise);
  try {
    await syncPromise;
  } finally {
    if (pendingProfileSyncs.get(user.uid) === syncPromise) {
      pendingProfileSyncs.delete(user.uid);
    }
  }
}

const PERSISTENT_TOKEN_KEY = 'abit_persistent_user_token';

export function savePersistentSessionToken(token: string): void {
  if (!token) return;
  try {
    localStorage.setItem(PERSISTENT_TOKEN_KEY, token);
  } catch {
    // ignore storage errors
  }
  try {
    window.AbitAndroidBridge?.saveSessionToken?.(token);
  } catch {
    // ignore bridge errors
  }
}

export function readPersistentSessionToken(): string | null {
  try {
    const nativeTok = window.AbitAndroidBridge?.getSessionToken?.();
    if (nativeTok && nativeTok.trim()) {
      return nativeTok.trim();
    }
  } catch {
    // ignore bridge errors
  }
  try {
    const localTok = localStorage.getItem(PERSISTENT_TOKEN_KEY);
    return localTok && localTok.trim() ? localTok.trim() : null;
  } catch {
    return null;
  }
}

export function clearPersistentSessionToken(): void {
  try {
    localStorage.removeItem(PERSISTENT_TOKEN_KEY);
  } catch {
    // ignore
  }
  try {
    window.AbitAndroidBridge?.clearSessionToken?.();
  } catch {
    // ignore
  }
}

export async function exchangeFirebaseForPersistentSession(user: User): Promise<string | null> {
  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/auth/google-session', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ idToken }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { token?: string };
    if (data.token) {
      savePersistentSessionToken(data.token);
      return data.token;
    }
    return null;
  } catch {
    return null;
  }
}

export {
  GoogleAuthProvider,
  signInWithCredential,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
};
