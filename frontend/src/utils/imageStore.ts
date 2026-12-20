/**
 * Stores image bytes (as data URLs) in IndexedDB, keyed by a hash.
 * The editor document only ever stores the hash + metadata — never the
 * actual bytes — so undo/redo history and note serialization stay light
 * regardless of how many/large the images are.
 */

const DB_NAME = 'images'
const STORE_NAME = 'images'
const DB_VERSION = 1

const dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DB_NAME, DB_VERSION)

  request.onupgradeneeded = () => {
    request.result.createObjectStore(STORE_NAME)
  }

  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

/** Wraps an IDBRequest in a real promise that resolves with its result. */
function promisifyRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function hashBytes(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Decodes a data URL to a Blob so we can hash its raw bytes (which matches
 *  the hash produced from the original file the data URL was created from). */
async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  return (await fetch(dataUrl)).blob()
}

async function hashAndStore(dataUrl: string, bytes: ArrayBuffer): Promise<string> {
  const hash = await hashBytes(bytes)
  // Dedupe: if we've already stored this exact image, don't write it again.
  const existing = await getImage(hash)
  if (!existing) await storeImage(hash, dataUrl)
  return hash
}

export async function storeImage(hash: string, dataUrl: string): Promise<void> {
  const db = await dbPromise
  const transaction = db.transaction(STORE_NAME, 'readwrite')
  transaction.objectStore(STORE_NAME).put(dataUrl, hash)
  // Wait for the whole transaction to commit, not just the individual
  // request, so callers can trust the write is durable once this resolves.
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function getImage(hash: string): Promise<string | undefined> {
  const db = await dbPromise
  const transaction = db.transaction(STORE_NAME, 'readonly')
  const request = transaction.objectStore(STORE_NAME).get(hash) as IDBRequest<
    string | undefined
  >
  const value = await promisifyRequest(request)
  return value ?? undefined
}

export async function deleteImage(hash: string): Promise<void> {
  const db = await dbPromise
  const transaction = db.transaction(STORE_NAME, 'readwrite')
  transaction.objectStore(STORE_NAME).delete(hash)
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = dataUrl
  })
}

async function getImageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  const img = await loadImage(dataUrl)
  return { width: img.naturalWidth, height: img.naturalHeight }
}

const MAX_IMAGE_DIMENSION = 2048
const IMAGE_QUALITY = 0.85

function hasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  const data = ctx.getImageData(0, 0, width, height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true
  }
  return false
}

/**
 * Downscales an image data URL so its longest side is at most `maxDimension`
 * pixels, then re-encodes it to reduce its byte size. Animated GIFs and SVGs
 * are left untouched. Images with transparency stay transparent: WebP is used
 * when available, otherwise PNG. Returns the original data URL when resizing
 * fails or would make the image larger.
 */
export async function resizeImageDataUrl(
  dataUrl: string,
  maxDimension = MAX_IMAGE_DIMENSION,
  quality = IMAGE_QUALITY,
): Promise<string> {
  try {
    const sourceMime = /^data:([^;,]+)/.exec(dataUrl)?.[1]?.toLowerCase() ?? ''
    // Canvas would flatten an animated GIF to one frame and rasterize an SVG.
    if (sourceMime === 'image/gif' || sourceMime === 'image/svg+xml') return dataUrl

    const img = await loadImage(dataUrl)
    const width = img.naturalWidth
    const height = img.naturalHeight
    if (!width || !height) return dataUrl

    const scale = Math.min(1, maxDimension / Math.max(width, height))
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))

    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return dataUrl
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

    const transparent = hasTransparency(ctx, targetWidth, targetHeight)
    const webp = canvas.toDataURL('image/webp', quality)
    let encoded: string
    if (webp.startsWith('data:image/webp')) {
      encoded = webp
    } else if (transparent) {
      // Never fall back to JPEG for transparent pixels; keep them in PNG.
      encoded = canvas.toDataURL('image/png')
    } else {
      encoded = canvas.toDataURL('image/jpeg', quality)
    }

    if (scale === 1 && encoded.length >= dataUrl.length) return dataUrl
    return encoded
  } catch (err) {
    console.error('Failed to resize image', err)
    return dataUrl
  }
}

/**
 * Hashes + stores a data URL's bytes and returns the attrs to hand straight to
 * editor.commands.insertImage(...) — deliberately with no `src`, so the
 * document only ever gets the reference, not the bytes.
 */
export async function prepareImageDataUrlForInsert(dataUrl: string, filename = '') {
  const blob = await dataUrlToBlob(dataUrl)
  const hash = await hashAndStore(dataUrl, await blob.arrayBuffer())

  const { width, height } = await getImageDimensions(dataUrl)

  return {
    hash,
    mime: blob.type,
    filename,
    size: blob.size,
    width,
    height,
    aspectRatio: width / height,
  }
}

/**
 * Hashes + stores a File's bytes and returns the attrs to hand straight to
 * editor.commands.insertImage(...) — deliberately with no `src`, so the
 * document only ever gets the reference, not the bytes.
 */
export async function prepareImageForInsert(file: File) {
  const dataUrl = await readFileAsDataURL(file)
  return prepareImageDataUrlForInsert(dataUrl, file.name)
}

export async function deleteAll(): Promise<void> {
  const db = await dbPromise;
  const transaction = db.transaction(STORE_NAME, "readwrite")
  transaction.objectStore(STORE_NAME).clear()
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}