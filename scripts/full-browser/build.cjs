const esbuild = require('esbuild'),
  fs = require('fs');
async function build() {
  await esbuild.build({
    entryPoints: ['pixels.js'],
    bundle: true,
    format: 'esm',
    outfile: process.env.MIA_FULL_BROWSER_DIR + '/pixels.js',
    plugins: [
      {
        name: 'lossless',
        setup(build) {
          build.onLoad({ filter: /core\/rfb\.js$/ }, async ({ path }) => {
            const src = fs.readFileSync(path, 'utf8');
            let code = src.replace(
              /encs\.push\(encodings\.(encodingJPEG|encodingH264|pseudoEncodingQualityLevel0 \+ this\._qualityLevel)\);/g,
              '',
            );
            if (code === src || code.includes('encs.push(encodings.pseudoEncodingQualityLevel0'))
              throw Error('noVNC encodings changed');
            // Keep lossless Tight, but never negotiate JPEG quality or video.
            if (
              /encs\.push\(encodings\.encoding(JPEG|H264)\)/.test(code) ||
              !code.includes('encs.push(encodings.encodingTight);')
            )
              throw Error('Unexpected noVNC encoding list');
            return { contents: code, loader: 'js' };
          });
        },
      },
    ],
  });
}
build();
