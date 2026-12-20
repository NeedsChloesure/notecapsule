import { getImage } from './imageStore.js'

/**
 * Turns the editor HTML into the HTML that is sent to the worker: images are
 * inlined as data URLs, `data-block-id` attributes are removed, and images
 * without a stored hash or data URL are dropped.
 */
export async function alterHTMLForPublishing(content: string): Promise<string> {
  const parser = new DOMParser()
  const doc = parser.parseFromString(content, 'text/html')
  const images = doc.querySelectorAll('img')
  for (const image of images) {
    const hash = image.dataset?.hash
    if (hash !== undefined) {
      const data = await getImage(hash)
      if (!data) {
        image.remove()
        continue
      }
      image.src = data
      image.removeAttribute("data-hash") // remove hash since the client will supply its own on receipt.
      continue
    }

    // No hash: the image entered the document outside the normal flow and
    // wasn't migrated to IndexedDB when it was inserted. Keep an inline data
    // URL rather than dropping the image; it is never re-stored here because
    // IndexedDB is cleared right after a successful publish.
    const src = image.getAttribute('src')
    if (src && src.startsWith('data:')) {
      continue
    }

    image.remove()
  }
  const elements = doc.body.querySelectorAll("[data-block-id]")
  for (const element of elements) {
    // remove all data-block-ids since Notesnook will create its own on receipt.
    // data-spacing *could* be removed but could functionally change the appearance of the content.
    // so it's not something we should do.
    element.removeAttribute("data-block-id")
  }
  return doc.body.innerHTML
}
