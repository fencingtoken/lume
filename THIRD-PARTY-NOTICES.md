# Third-party notices

Lume's file-type icons include simplified marks for a few programming languages.
All of them are original drawings on Lume's 16-unit icon grid (no official artwork
and no third-party icon-set files were traced or copied), except the JavaScript
mark, which uses the logo.js geometry and colours under its MIT licence. Geometry:
`src/assets/icons/fileGlyphs.ts`; colours: `src/styles/file-icons.css`.

| Icon | Used for | Source | Licence / policy |
| --- | --- | --- | --- |
| Gopher head (`gopher`) | `.go` files | Go gopher by Renée French | CC BY 4.0 |
| Gear and R (`rust-gear`) | `.rs` files | Rust logo, Rust Foundation | CC BY 4.0 |
| Two snakes (`python`) | `.py` files | Python logo, Python Software Foundation | PSF Trademark Usage Policy |
| Duke (`duke`) | `.java` files | Duke, the Java mascot (Sun Microsystems, now Oracle) | New BSD licence |
| logo.js square (`js-logo`) | `.js` files | logo.js by Christopher Williams | MIT |

The TypeScript tile, the container pictogram for Dockerfiles and compose files,
and every other file icon are Lume's own designs. The container pictogram uses
Docker's published brand blue (#1D63ED) as its colour; it does not reproduce any
Docker logo.

## Go gopher

The Go file icon is adapted and simplified from the Go gopher, designed by Renée
French, licensed under the Creative Commons Attribution 4.0 International licence
(https://creativecommons.org/licenses/by/4.0/). Changes: redrawn from scratch as a
flat three-colour 16×16 icon. Only the gopher is used; the Go logo/wordmark is not.

## Rust logo

The Rust file icon is adapted and simplified from the Rust logo by the Rust
Foundation, licensed under the Creative Commons Attribution 4.0 International
licence (https://creativecommons.org/licenses/by/4.0/). Changes: redrawn from
scratch as a flat one-colour 16×16 icon. Use follows the Rust Foundation's
trademark policy for referring to the Rust language.

## Python logo

The Python file icon is a two-snake mark drawn for Lume in the official colours
#3776AB and #FFD43B, used to denote Python files under the Python Software
Foundation Trademark Usage Policy (https://www.python.org/psf/trademarks/). The
colours are the same in every theme; light themes add a thin olive edge outside the
yellow snake for contrast. "Python" and the Python logos are trademarks or
registered trademarks of the Python Software Foundation.

## Duke

The Java file icon is a simplified Duke drawn for Lume. The OpenJDK Duke project
states: "Duke is the Java mascot, which was open sourced by Sun on November 13,
2006 under the New BSD license."
(https://wiki.openjdk.org/spaces/duke/pages/51282050/Main). The official artwork
repository (https://github.com/openjdk/duke) ships no LICENSE file or copyright
line, so none is reproduced here. The New BSD licence terms follow:

    Redistribution and use in source and binary forms, with or without
    modification, are permitted provided that the following conditions are met:

    1. Redistributions of source code must retain the above copyright notice,
       this list of conditions and the following disclaimer.
    2. Redistributions in binary form must reproduce the above copyright notice,
       this list of conditions and the following disclaimer in the documentation
       and/or other materials provided with the distribution.
    3. Neither the name of the copyright holder nor the names of its
       contributors may be used to endorse or promote products derived from this
       software without specific prior written permission.

    THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
    AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
    IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
    ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
    LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
    CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
    SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
    INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
    CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
    ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
    POSSIBILITY OF SUCH DAMAGE.

Java and Duke-related trademarks belong to Oracle and/or its affiliates.

## logo.js (JavaScript)

The JavaScript file icon uses the logo.js square and colours (#F7DF1E with black
letters) from https://github.com/voodootikigod/logo.js. Light themes add a thin
olive ring around the square for contrast.

    The MIT License (MIT)

    Copyright (c) 2011 Christopher Williams

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in
    all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
    THE SOFTWARE.

## Bundled dependencies

The app bundles open-source npm packages and Rust crates under their own licences. Each
package's licence text ships in its source (`node_modules/<name>/LICENSE`, or the crate on
crates.io). Audit with `pnpm licenses list --prod` and `cargo metadata`.

Almost all of them are MIT, Apache-2.0, BSD, ISC or similar permissive licences. Ones with
extra conditions:

| Component | Licence | Note |
| --- | --- | --- |
| Inter, JetBrains Mono, Newsreader (`@fontsource-variable/*`) | SIL OFL 1.1 | Fonts are bundled unmodified; the OFL text is in each package. |
| elkjs (via Mermaid) | EPL-2.0 OR GPL-3.0-or-later | Used under EPL-2.0, unmodified; source at https://github.com/kieler/elkjs. |
| DOMPurify | MPL-2.0 OR Apache-2.0 | Used under Apache-2.0. |
| JSZip | MIT OR GPL-3.0-or-later | Used under MIT. |
| Some Rust crates (e.g. `cssparser`, `selectors` via Tauri) | MPL-2.0 | Unmodified; sources on crates.io. |

