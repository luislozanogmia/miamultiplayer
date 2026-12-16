const esbuild = require('esbuild'),
  fs = require('fs');
async function build() {
  await esbuild.build({
    entryPoints: ['pixels.js'],
    bundle: true,
    format: 'esm',
    outfile: process.env.RUNTIME_DIRECTORY + '/pixels.js',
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
            for (const name of ['encodingTight', 'encodingTightPNG']) {
              const line = 'encs.push(encodings.' + name + ');';
              if (!code.includes(line)) throw Error('noVNC preference changed');
              code = code.replace(line, 'if(location.hash!=="#vm") ' + line);
            }
            return { contents: code, loader: 'js' };
          });
        },
      },
    ],
  });
}
build();
