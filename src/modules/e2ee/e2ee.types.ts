export interface PreKeyPublicInput {
  keyId: number;
  publicKey: string;
}

export interface SignedPreKeyPublicInput {
  keyId: number;
  publicKey: string;
  signature: string;
}

export interface RegisterDeviceInput {
  deviceId: number;
  deviceName?: string;
  registrationId: number;
  identityKey: string;
  signedPreKey: SignedPreKeyPublicInput;
  oneTimePreKeys: PreKeyPublicInput[];
}

export interface DeviceSummary {
  id: string;
  userId: string;
  deviceId: number;
  deviceName: string;
  registrationId: number;
  identityKey: string;
  signedPreKeyId: number;
  availablePreKeys: number;
  isPrimary: boolean;
  isRevoked: boolean;
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface DevicePreKeyBundle {
  userId: string;
  deviceId: number;
  isPrimary: boolean;
  registrationId: number;
  identityKey: string;
  signedPreKey: {
    keyId: number;
    publicKey: string;
    signature: string;
  };
  oneTimePreKey: {
    keyId: number;
    publicKey: string;
  } | null;
}

export interface EncryptedEnvelope {
  recipientUserId: string;
  recipientDeviceId: number;
  type: number;
  body: string;
}
