import { z } from "zod";

const base64PublicKeySchema = z
  .string()
  .trim()
  .min(16, "Invalid public key")
  .max(512, "Key too long");

export const preKeySchema = z.object({
  keyId: z.number().int().min(1).max(2_147_483_647),
  publicKey: base64PublicKeySchema,
});

export const signedPreKeySchema = z.object({
  keyId: z.number().int().min(1).max(2_147_483_647),
  publicKey: base64PublicKeySchema,
  signature: z.string().trim().min(16).max(512),
});

export const registerDeviceSchema = z.object({
  deviceId: z.number().int().min(1).max(2_147_483_647),
  deviceName: z.string().trim().min(1).max(120).optional().default("Web Browser"),
  registrationId: z.number().int().min(1).max(2_147_483_647),
  identityKey: base64PublicKeySchema,
  signedPreKey: signedPreKeySchema,
  oneTimePreKeys: z.array(preKeySchema).max(200).default([]),
});

export const deviceIdParamSchema = z.object({
  deviceId: z.coerce.number().int().min(1).max(2_147_483_647),
});

export const userIdParamSchema = z.object({
  userId: z.string().uuid("Invalid user ID"),
});

export const replenishPreKeysSchema = z
  .object({
    signedPreKey: signedPreKeySchema.optional(),
    oneTimePreKeys: z.array(preKeySchema).max(200).optional().default([]),
  })
  .refine(
    (data) => Boolean(data.signedPreKey) || data.oneTimePreKeys.length > 0,
    {
      message: "Provide a signedPreKey or at least one one-time prekey",
    }
  );
