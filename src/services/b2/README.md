# Backblaze B2 Storage Service (`src/services/b2`)

Isolated, reusable Backblaze B2 storage module built on `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` using Backblaze B2's S3-compatible API.

## Environment Variables

Configure the following variables in `.env`:

```env
B2_KEY_ID=your-key-id
B2_APPLICATION_KEY=your-application-key
B2_BUCKET_NAME=your-bucket-name
B2_ENDPOINT=https://s3.us-west-004.backblazeb2.com
B2_REGION=us-west-004
```

`getB2Config()` validates these lazily when any B2 operation is called, and `isB2Configured()` checks whether all five are present.

## Usage

Import from `@/services/b2` or `../../services/b2`:

```ts
import {
  uploadImage,
  uploadVideo,
  uploadAudio,
  downloadFile,
  deleteFile,
  getPublicFileUrl,
  getSignedDownloadUrl,
  B2StorageError,
} from "../../services/b2";
```

### Upload Media

```ts
const image = await uploadImage({
  body: imageBuffer,
  contentType: "image/jpeg",
  folder: "avatars/user-123",
  fileName: "avatar.jpg",
});
// -> { key, bucket, contentType, sizeBytes, etag, url }

const video = await uploadVideo({
  body: videoBuffer,
  contentType: "video/mp4",
  key: "videos/custom-id.mp4",
});

const audio = await uploadAudio({
  body: audioBuffer,
  contentType: "audio/mpeg",
});
```

### Download / Read a File

```ts
const file = await downloadFile("images/photo.jpg");
// -> { key, bucket, body: Buffer, contentType, contentLength, etag, metadata }
```

### Delete a File

```ts
await deleteFile("images/photo.jpg");
// -> { key, bucket, deleted: true }
```

### Generate URLs

```ts
// Direct S3-compatible URL (for public buckets)
const publicUrl = getPublicFileUrl("images/photo.jpg");

// Pre-signed authorized download URL (default 3600s, max 604800s)
const signedUrl = await getSignedDownloadUrl("images/photo.jpg", {
  expiresInSeconds: 900,
});
```

## Error Handling

All validation, configuration, and SDK errors are wrapped in `B2StorageError` with a `code` property (e.g. `B2_CONFIG_MISSING`, `B2_EMPTY_FILE`, `B2_INVALID_CONTENT_TYPE`, `B2_UPLOAD_FAILED`, `B2_DOWNLOAD_FAILED`, `B2_DELETE_FAILED`, `B2_SIGNED_URL_FAILED`).
