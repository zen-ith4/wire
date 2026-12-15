// Shared client-side validation for image uploads (user avatar/banner and
// group avatar). Mirrors the server's AVATAR_MIME_MAP (config/multer.js) and
// the 5 MB default AVATAR_MAX_MB so obviously invalid picks fail before the
// request; the server still enforces the real limit.

export const AVATAR_IMAGE_TYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
];

const AVATAR_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

export function validateImageFile(file, maxBytes) {
    const name = typeof file?.name === 'string' ? file.name : '';
    const dot = name.lastIndexOf('.');
    const ext = dot === -1 ? '' : name.slice(dot).toLowerCase();

    if (
        !AVATAR_IMAGE_TYPES.includes(file?.type) ||
        !AVATAR_IMAGE_EXTENSIONS.includes(ext)
    ) {
        return 'Please choose a JPG, PNG, WEBP, or GIF image.';
    }

    if (file.size > maxBytes) {
        return `Image is too large (max ${Math.round(
            maxBytes / (1024 * 1024)
        )}MB).`;
    }

    return null;
}
