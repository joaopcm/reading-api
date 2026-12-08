import { strToU8, zipSync } from 'fflate';

type MakeEpubOptions = {
  title?: string;
  author?: string;
  spine: string[];
  cover?: { bytes: Uint8Array; style: 'epub2' | 'epub3' };
};

export function makeEpub(options: MakeEpubOptions): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
  };

  const items: string[] = [];
  const itemrefs: string[] = [];
  options.spine.forEach((html, index) => {
    const href = `text/part ${index}.xhtml`;
    files[`OEBPS/${href}`] = strToU8(html);
    items.push(
      `<item id="p${index}" href="${encodeURI(href)}" media-type="application/xhtml+xml"/>`,
    );
    itemrefs.push(`<itemref idref="p${index}"/>`);
  });

  let coverMeta = '';
  if (options.cover) {
    files['OEBPS/images/cover.jpg'] = options.cover.bytes;
    const properties =
      options.cover.style === 'epub3' ? ' properties="cover-image"' : '';
    items.push(
      `<item id="img" href="images/cover.jpg" media-type="image/jpeg"${properties}/>`,
    );
    if (options.cover.style === 'epub2') {
      coverMeta = '<meta name="cover" content="img"/>';
    }
  }

  const title = options.title ? `<dc:title>${options.title}</dc:title>` : '';
  const author = options.author
    ? `<dc:creator>${options.author}</dc:creator>`
    : '';
  files['OEBPS/content.opf'] = strToU8(
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${title}${author}${coverMeta}</metadata><manifest>${items.join('')}</manifest><spine>${itemrefs.join('')}</spine></package>`,
  );

  return zipSync(files);
}
