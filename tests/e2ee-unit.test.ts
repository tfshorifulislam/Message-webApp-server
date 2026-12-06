import { describe, expect, it } from "vitest";
import {
  registerDeviceSchema,
  replenishPreKeysSchema,
} from "../src/modules/e2ee/e2ee.validation";
import { sendMessageSchema } from "../src/modules/messages/messages.validation";

describe("E2EE key registration and encrypted envelope validation", () => {
  it("validates public key bundle registration without private keys", () => {
    const valid = registerDeviceSchema.parse({
      deviceId: 1,
      deviceName: "Chrome on Windows",
      registrationId: 12345,
      identityKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      signedPreKey: {
        keyId: 1,
        publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        signature: "SIGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      oneTimePreKeys: [
        { keyId: 1, publicKey: "PK1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      ],
    });
    expect(valid.deviceId).toBe(1);
    expect(valid.oneTimePreKeys).toHaveLength(1);

    expect(() =>
      registerDeviceSchema.parse({
        deviceId: 0,
        registrationId: 12345,
        identityKey: "short",
      })
    ).toThrow();
  });

  it("validates prekey replenishment", () => {
    const parsed = replenishPreKeysSchema.parse({
      oneTimePreKeys: [
        { keyId: 10, publicKey: "PK10AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      ],
    });
    expect(parsed.oneTimePreKeys[0]?.keyId).toBe(10);
    expect(() =>
      replenishPreKeysSchema.parse({ oneTimePreKeys: [] })
    ).toThrow();
  });

  it("validates encrypted message envelopes", () => {
    const parsed = sendMessageSchema.parse({
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 1,
      encryptedEnvelopes: [
        {
          recipientUserId: "11111111-1111-4111-8111-111111111111",
          recipientDeviceId: 2,
          type: 3,
          body: "CIPHERTEXT_BASE64",
        },
      ],
    });
    expect(parsed.isEncrypted).toBe(true);
    expect(parsed.encryptedEnvelopes?.[0]?.type).toBe(3);
  });
});
