// Stand-in for puppeteer-core in the Worker bundle: connectors there must be given launch = Browser Run (src/browser.mjs).
const fail = () => { throw new Error('Worker 版不能開本機瀏覽器：連線程式要傳入 Browser Run 的 launch。'); };
export default { launch: fail, connect: fail };
