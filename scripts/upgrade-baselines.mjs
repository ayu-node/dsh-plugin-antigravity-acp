import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, runtime } from './release-policy.mjs';

// Only individually reviewed source or package descriptors are accepted.
const manifests = new Map([
  ['1bb9c4ced81606696a887b6c43d2804c1b12867c678d40999584955d87cb6ff5', '0.9.1-beta.1'],
  ['1e0f6edc2b8f0c6a46fc712a3a0b8c1ba8478839a962373c4d7ecf9066da75fd', '0.9.2-beta.2'],
  ['3495a0f14b24e256401245943da75761c81b3c3ab8469927ea3cad1ece54d51b', '0.9.2-beta.2'],
  ['bac047eb1b32776bb4d4e779d07a8dd4d36d08c0ec081c8cc4afd7ba1aa9ce4d', '0.9.2-beta.3'],
  ['60f27aff101c8e633340ba35867b7e5b531b75a88a9a8a65ff16de4f66bfd816', '0.9.2-beta.3'],
  ['6ac398e79d4d075040a18ee79dc0a65934db3c6c1bc06df395cdffa6bfeeca41', '0.9.3-beta.1'],
  ['0320c73c1d81b760065cab7a6be8a6f1091588187a25f7f4269c91bbd460c4a8', '0.9.3-beta.1'],
  ['e7c73e4110323bc8c9f6c0113568ed6f6da66be00d802b845ff13ce8d26a0b40', '0.9.3-beta.2'],
  ['7f2df1b940be58746e17d38bbc13d047980f525f6d76fd6e679cd22995187d8d', '0.9.3-beta.2'],
  ['bdf2721e4a0d9927e9ca1e91b532db70e18eb15585d645573044191548d62ae2', '0.9.3-beta.3'],
  ['94b61ee86db9677e7a3416094052555beeb1022f9419fc818d081e9783dfbe05', '0.9.3-beta.3'],
  ['71d43eb09fbe3b9b6fb4758d1f05ac00ca7eec137647bb7e9bd59d4870ef61f0', '0.9.3-beta.4'],
  ['c886b3d2e327787fd7c626b8e1759bdd19ddf94a107dbe38ff743a481015911d', '0.9.3-beta.4'],
  ['100b3c58be6508b5e18a9af02940d5f9c8beae99d49297dbae1ddd011cf5a677', '0.9.3-beta.5'],
  ['86949b901876bf808e59e69669a862c184f3784fbb745de41514cddb52d9fbd4', '0.9.3-beta.5'],
  ['af5648642c64d75baaee1a9b47cd47529f63d86198908ca8aa6404695c95c9c4', '0.9.3-beta.6'],
  ['d4ead9f2febc1bab706294024de5e0eca287186970f7289ac73bcb3b2a313bc0', '0.9.3-beta.6'],
  ['d6bdfce8fe7fedac539fcde8133a66c4203315ffa896a0040c6e972cf0989881', '0.9.3-beta.7'],
  ['c7d81a35c6ad0c37d073a4c4c52b6adbca821874631cfc67fc0649dee1d2e272', '0.9.3-beta.7'],
  ['ab2ad385639eda4488e5280a21d27304cc58a2ac81f590487073d2e6cefad0d6', '0.9.3-beta.8'],
  ['1138cc8771efa69fc7e05cc443ec3abdc4982b3ffc941854211401669676afd0', '0.9.3-beta.8'],
  ['bf961a842620e982d4e2d7f50313fdfd2d3a301dfa3362312d25123757ee4e65', '0.9.3-beta.9'],
  ['827517534ed3bdb092a68abc1bf7feb03ac03a60ca859c045f49059a4a9fb521', '0.9.3-beta.9'],
  ['d4024306cba06e69d1e7b84cbfd68479bbd4b45c4a6489e3054a0460bb93a637', '0.9.3-beta.10'],
  ['c6d81c735073898a4c242c34dcb350c0bf680df6fc5694865705483439df3819', '0.9.3-beta.10'],
  ['9e399f2a8d3f5fa3693e7af6e35d4476d6b40f7c18debb9e6c48b8fd18c9287e', '0.9.3-beta.11'],
  ['12586927ac8af762bac1b79d7fe2abf4b06ac6fcad8b97787390029fe1faad56', '0.9.3-beta.11'],
  ['fa09b197073fd79986a29e4ec92ab64bb69f7c5c42b7901538017c74360b2409', '0.9.3-beta.12'],
  ['2d760c03a66e792743e50baaa7b0203d869abf15e91e3daaf29acdf9c075522c', '0.9.3-beta.12'],
  ['c358075b43ca34f01aeabd52f42713444b7a1472ebd25332e5af856ea3eb35d2', '0.9.3-beta.13'],
  ['db6afbfa06ba00f28283569e2158072e76d4b776da2180de47417ae2e74bd768', '0.9.3-beta.13'],
  ['458503281c235dfd28ff7e5215cdefb897ecd1c5d784b37132b86b3f9eba62b1', '0.9.3-beta.14'],
  ['2eeb3ddd03e99a711f698d1a2fb32b6ad80851b037eeb567bdb2d444ca5e9dcd', '0.9.3-beta.14'],
  ['899ae61f9e3f176a69eef692fa58d1566f13487fbc77226170c1fe7665ff7c98', '0.9.3-beta.15'],
  ['f4f30ecccd468a47e5de6fc10731cdb025120b56011114e6c82a747efa8a0b3a', '0.9.3-beta.15'],
  ['6a1ddeb3d578cd8376aa20c30b4655df14c72d913165cc5cb7dbbe3a4d410cdf', '0.9.3-rc.1'],
  ['7dd8ed51d3a56d7a3a4a014cdf4ef8bfabb835b65cdd68d1fd14874fb6ad2d19', '0.9.3-rc.1'],
  ['6f477c9133c8556a1700e22b4e9ce637c9d88de4bc697a90e84b8d66fa03b169', '0.9.3-rc.2'],
  ['d882661aea9e41db62405575541a2d6bd13dfea053e8a5bcec1214bacd67df3a', '0.9.3-rc.2'],
  // RC.8 source (LF/CRLF) and reviewed packed descriptor.
  ['2f49ecc2301e9db9c07617cc20e610400d77c573ca231d97ed8864071d5d4602', '0.9.3-rc.8'],
  ['7ba401a766dc63cdd5630119d233f4d761c8a358a92e8b196cccc1a0b4bffe3d', '0.9.3-rc.8'],
  ['2ffdf1488f7347abb711e4b80b0d90f0e642e35dbe8c1b30bee2b236f31ef528', '0.9.3-rc.8'],
  // RC.7 source (LF/CRLF) and reviewed packed descriptor.
  ['84eace1eff2763d1e4602ac0f69d721092c5e997906eaa292b79aa697b756157', '0.9.3-rc.7'],
  ['fab491db631ad65516fa71ead6ada8afea471c867d59bf41c84dc05d71d0418c', '0.9.3-rc.7'],
  ['9c35a50a024394bf02be8fec90c90a96604db517aa2cf1131c7616578197f692', '0.9.3-rc.7'],
  // RC.6 source (LF/CRLF) and reviewed packed descriptor.
  ['5d040f6315d9e3ca3906d43aeee27476ddef0976fac4b433d49e0c2cf8d03a29', '0.9.3-rc.6'],
  ['23ff034fc8c80f10d01e2983bb7664f75094954d8913f2acee716addc1d69d5f', '0.9.3-rc.6'],
  ['cc52503d765a5853374e2867c0c6f4d2f503e1a04db0fdf5e6cf1c36bc49d4d0', '0.9.3-rc.6'],
  // RC.5 source (LF/CRLF) and reviewed packed descriptor.
  ['0b72f6efa6347549d6b66fdc350639c3e6b80e3c187d79618d233602605948d2', '0.9.3-rc.5'],
  ['beb03b1012a00351ba803541e1094d9026e32f75ebb93ee7ae6451ec1fb882b7', '0.9.3-rc.5'],
  ['d46c87563a8c5207a08b270ffabcd2ca0782c541c4c168127530eddc43a48c1b', '0.9.3-rc.5'],
  // RC.4 source (LF/CRLF) and reviewed packed descriptor.
  ['4c2fa43bad2571884b07c8481459688a9f32f50adb9d38578bafd7c3db85fb59', '0.9.3-rc.4'],
  ['3e6a5ae4821415e7ac0932cf627fa0ca4310a32319b294c230fdb9babedcc7fc', '0.9.3-rc.4'],
  ['b9d4d86738444a8f26b0e57cb3a9a0e42b9c07bc939cf7e6d1e80a1aa1676416', '0.9.3-rc.4'],
  // RC.3 source (LF/CRLF), followed by distinct packed descriptors.
  ['3cb171af98064c945afea39286daf6102ee6af1b8528fd580d58f8142d79d4cc', '0.9.3-rc.3'],
  ['52e1eba7bbd777b59ed48d8ed8cfea8b53e16a33921891d9ce440e5d31aa3f07', '0.9.3-rc.3'],
  ['e3e8510060808732b8aa0733f0f90957c1d7684504f29044f93656bb0af9b3e0', '0.9.3-beta.5'],
  ['cd17b4bc11586010697c82e933bf276416bf004f0bf2d55e37969a2320cec0c9', '0.9.3-beta.6'],
  ['09764ff6441ba8cdf8c1365b7b5a115ab15c3ef271e8d93f5f58ab033c2990d8', '0.9.3-beta.9'],
  ['af5d6062164dc8cb40cf5505d124140441bfee973f97bb049a714da8c91129ec', '0.9.3-beta.10'],
  ['3dcc25566af2db6fbeb1b79dcaa82b68c84359c9b8d01a2ee234d087774a3405', '0.9.3-beta.11'],
  ['27077303fe56c68c3bafbfc8a0e7e878ff5907dfe326b49583158a1f079f4e02', '0.9.3-beta.12'],
  ['4540a05fb5f7bad9259e6c435f13f201646f3e94c68b8b43cad6398679367bb8', '0.9.3-beta.13'],
  ['fb41e4f0743278757732fe47d0f408d3ab627262639bea1131a173a2db9629ac', '0.9.3-beta.14'],
  ['19d4400a9a0c01eb9b4ddd24058ed9043c93da909e82e77bd9ffac777f4c34f6', '0.9.3-beta.15'],
  ['8e86e1602e498c81ddd896d53ad25529be6d9fc69bb9add6da5b15a381e1b38f', '0.9.3-rc.1'],
  ['097102c03601e05e1de0ec802aa745782a78555e375abe532098d59c821ed49d', '0.9.3-rc.2'],
  ['9504a33dac5bde51772dc0eff81b5d58f8dbee8a4dce2944888b69ab9d941641', '0.9.3-rc.3'],
]);

export function previousVersion(info) {
  const origin = manifests.get(digest(info));
  assert(origin, 'unknown local baseline descriptor');
  return origin;
}

// Copy only the files used by the isolated host. Never load scripts from a previous package.
export function stagePrevious(active, folder) {
  const info = readFileSync(join(folder, 'package.json'));
  const origin = previousVersion(info);
  writeFileSync(join(active, 'package.json'), info, { flag: 'wx' });
  // Pin the historical runtime separately from this release.
  const frozen = {
    ...runtime,
    // Preserve the 0.9.3 runtime shared by older archives before per-version overrides.
    'lib/accounts.js': 'f082776003e4530144e58f65aa33539406bd6d2944cb661809df45651594a6aa',
    'lib/acp-client.js': '1fb31628c56d2339dc901edcc8b2e2095aad967efd7fba32405f36f4fcfafb5f',
    'lib/client.js': '94021ede0a2fb97b5970569ffa8cc5e362eba05c856df2c09874d23d64a3275d',
    'lib/index.js': '8b17f9c97d8dfdf562dfb596505d30f30891eb08cbc5e769c0ab7f5fea2c956a',
    'lib/llm-adapter.js': '2dfc367f9c77b53738f39e87dba090ab359c3ee3027e340b60695b7d9e1ba222',
    'lib/tool-bridge.js': '9439cb0bd588563f0df24e8b2066ce88b168d6bf290465f221f49acf2b3225c0',
  };
  if (origin === '0.9.3-rc.8') {
    frozen['lib/llm-adapter.js'] = '2dfc367f9c77b53738f39e87dba090ab359c3ee3027e340b60695b7d9e1ba222';
  } else if (origin === '0.9.3-rc.7') {
    frozen['lib/llm-adapter.js'] = 'dee41d3548aa2ae75744233313b82be5d3b16aa447818d167e1f8f0d9bd94447';
  } else if (origin === '0.9.3-rc.6') {
    frozen['lib/llm-adapter.js'] = '186143cd412155f0c0d7195c1e43fe9875a9b3d4ce436f23925820404a75145a';
  } else if (origin === '0.9.3-rc.5') {
    frozen['lib/llm-adapter.js'] = '993580f463b9bbe080cd498a4f58f8380fe39234fd2e9ca6e84cd60434432b76';
  } else {
    applyLegacyPins(frozen, origin, folder);
  }
  for (const [file, hash] of Object.entries(frozen)) {
    const data = readFileSync(join(folder, file));
    assert.equal(digest(data), hash, file);
    mkdirSync(join(active, file, '..'), { recursive: true });
    writeFileSync(join(active, file), data, { flag: 'wx' });
  }
  return origin;
}

function applyLegacyPins(frozen, origin, folder) {
  frozen['lib/services/llm/context-optimizer.js'] = 'd7108cca6c7d091ad29c7cc15a74f7a4a5d28400a723350d53db96c61f17c844';
  frozen['lib/client.js'] = '1a50c15b163697f34c0958e8959fecdf9b28d1f790565a70000955d926d62185';
  frozen['lib/services/llm/usage-journal.js'] = '5a13384b467cd3512578e77a16d0b7fa0998b33764c436990db05ce086dd8a8a';
  frozen['lib/transport/acp-rpc.js'] = '3297bb0b73c36ff1c92c43b89a45f3abe06433854eb9c04069bbe00853e10fad';
  frozen['lib/tool-bridge.js'] = 'd87ea670d9992dfd6330517ba59faa9bfa3aab042209296861199471f6e58211';
  frozen['lib/llm-adapter.js'] = 'd3f5cab50faaaea04f786e07cdc635e6823230dfa4c41def090ce3a042f59122';
  if (origin === '0.9.3-rc.2' || origin === '0.9.3-rc.3' || origin === '0.9.3-rc.4') {
    frozen['lib/client.js'] = '94021ede0a2fb97b5970569ffa8cc5e362eba05c856df2c09874d23d64a3275d';
    frozen['lib/transport/acp-rpc.js'] = 'e051556685a5f56e848b04877ef16f230ac29a9e0673fa66713226286d13ab41';
    frozen['lib/tool-bridge.js'] = '8f927991963e4254704ee674c73559de6286a73875d2fedfd5a1558ebf4a4094';
    frozen['lib/llm-adapter.js'] = '2a0ec4df8a14f69ce85a42d442850bab07e5e342694bae9cfd8fe4035fdc6860';
    frozen['lib/services/llm/usage-journal.js'] = 'b23b6d5960a7f884b928e22bd6d8f8718b9dca41f073b16fdd02bc144d168ba1';
    frozen['lib/acp-client.js'] = '1fb31628c56d2339dc901edcc8b2e2095aad967efd7fba32405f36f4fcfafb5f';
  } else if (origin === '0.9.3-beta.15' || origin === '0.9.3-rc.1') {
    frozen['lib/client.js'] = '9b38f4f5d19837649363726adf300f66e1676841e7d6b8212b5c411941cb6bf6';
    frozen['lib/transport/acp-rpc.js'] = 'e051556685a5f56e848b04877ef16f230ac29a9e0673fa66713226286d13ab41';
    frozen['lib/tool-bridge.js'] = '8f927991963e4254704ee674c73559de6286a73875d2fedfd5a1558ebf4a4094';
    frozen['lib/llm-adapter.js'] = '2a0ec4df8a14f69ce85a42d442850bab07e5e342694bae9cfd8fe4035fdc6860';
    frozen['lib/services/llm/usage-journal.js'] = 'b23b6d5960a7f884b928e22bd6d8f8718b9dca41f073b16fdd02bc144d168ba1';
    frozen['lib/acp-client.js'] = '1fb31628c56d2339dc901edcc8b2e2095aad967efd7fba32405f36f4fcfafb5f';
  } else if (origin === '0.9.3-beta.14') {
    frozen['lib/client.js'] = '9b38f4f5d19837649363726adf300f66e1676841e7d6b8212b5c411941cb6bf6';
    frozen['lib/transport/acp-rpc.js'] = 'e051556685a5f56e848b04877ef16f230ac29a9e0673fa66713226286d13ab41';
    frozen['lib/tool-bridge.js'] = '8f927991963e4254704ee674c73559de6286a73875d2fedfd5a1558ebf4a4094';
    frozen['lib/llm-adapter.js'] = '2a0ec4df8a14f69ce85a42d442850bab07e5e342694bae9cfd8fe4035fdc6860';
    frozen['lib/services/llm/usage-journal.js'] = 'b23b6d5960a7f884b928e22bd6d8f8718b9dca41f073b16fdd02bc144d168ba1';
    frozen['lib/acp-client.js'] = '6fc12422191a4ee2aef18bc7b6ec70517f7b88f3126af904dd7de2ab601ac2ab';
  } else if (origin === '0.9.3-beta.13') {
    frozen['lib/client.js'] = '3190909af1e374155d4e5530da3b3b65c3849609d4629cd7cde766ccd16c3aac';
    frozen['lib/transport/acp-rpc.js'] = 'e051556685a5f56e848b04877ef16f230ac29a9e0673fa66713226286d13ab41';
    frozen['lib/tool-bridge.js'] = '8f927991963e4254704ee674c73559de6286a73875d2fedfd5a1558ebf4a4094';
    frozen['lib/llm-adapter.js'] = '44ab7c8e7f00be1a3491f0ee9cb9c0e281ad8493621db6581ffcd31806450c8d';
    frozen['lib/services/llm/usage-journal.js'] = 'e55f64ff00902bd51e88386ce1858d7c97cb0aa26149abf4a76fe2cea95fad0f';
    frozen['lib/acp-client.js'] = '9971ae846c566568b9d4d3f3b9438b9de7ead1eb2c39425182ad9b7808412261';
  } else if (origin === '0.9.3-beta.12') {
    frozen['lib/client.js'] = '7dc825faf7bc3b11c12ff9c0a4f2ca4af97164047fc41f20aa600209bc72e58e';
    frozen['lib/transport/acp-rpc.js'] = 'e051556685a5f56e848b04877ef16f230ac29a9e0673fa66713226286d13ab41';
    frozen['lib/tool-bridge.js'] = '8f927991963e4254704ee674c73559de6286a73875d2fedfd5a1558ebf4a4094';
    frozen['lib/llm-adapter.js'] = '1be236f2615f5b47a62f4caf1ee3adfaea054dca42b71342eef47a5fd2521cb1';
    frozen['lib/services/llm/usage-journal.js'] = 'bd8ba665f2ac368a2d6bd4875526499a3972c20a03d7444482d89db3b672afa6';
    frozen['lib/acp-client.js'] = '6c78786695ef9ce282493a841a4206372309e1cca3bab3c693bc5dd481109bba';
  } else if (origin === '0.9.3-beta.11') {
    frozen['lib/client.js'] = '40113c5455613c8a795da82cb67bf75b7c09c98c9d5571361073551759964bb8';
    frozen['lib/transport/acp-rpc.js'] = 'ffb3c41df312084f376f9e0867f0bdd0e9046d5610ad1bc81e638f99adb263c1';
    frozen['lib/tool-bridge.js'] = '7049639eacb58f07675918838a1ef29e3754c06996ac29a3af4846375e9f9317';
    frozen['lib/llm-adapter.js'] = '1be236f2615f5b47a62f4caf1ee3adfaea054dca42b71342eef47a5fd2521cb1';
    frozen['lib/services/llm/usage-journal.js'] = '206bea7610e2866a7348da99d37629e7b3424a7e19ed694067a0baa449139e6e';
    frozen['lib/acp-client.js'] = '2b1a290787f0050ca5e100b2910d457d901ff588d4501e600380022d416a33c2';
  } else if (origin === '0.9.3-beta.10') {
    frozen['lib/transport/acp-rpc.js'] = 'ffb3c41df312084f376f9e0867f0bdd0e9046d5610ad1bc81e638f99adb263c1';
    frozen['lib/client.js'] = 'e35eece22b1d5a9440a67555efcee59a74f493697f38ab0080e6c49f7e15a94d';
    frozen['lib/services/llm/usage-journal.js'] = '7b27b11c60b0add214c40264b2e29fca6f030a3db8bb800350fefa12e93a323e';
    frozen['lib/acp-client.js'] = '9abfcdffb0df0d813e360abbd34b73ea8d889f79947e68aff96fa5ea0e4edd2d';
  } else if (origin === '0.9.3-beta.9') {
    frozen['lib/client.js'] = '11d06519ad7209a4ffda95e7b02750d8ef60dc6f9f676358764ac4994c1c5b2f';
    frozen['lib/services/llm/usage-journal.js'] = 'a44819e29c59b968012497d31c7efc567357eb02b85f967f5b13524a33eb87ec';
    frozen['lib/acp-client.js'] = '75828ed1879e721cb6c75ed6e3cf691832b78e1ffc9983a9ca4a31c01db12d25';
    // Beta.9 and its local P1 correction share a descriptor. Only the manager changed.
    const original = '0622681d18c81a6919ec1f802e85a8699afa17b1dbdcf9aae2562609a9740a94';
    if (digest(readFileSync(join(folder, 'lib/acp-client.js'))) === original) frozen['lib/acp-client.js'] = original;
  } else if (origin === '0.9.3-beta.8') {
    frozen['lib/acp-client.js'] = 'd90f1dd2897460a720f68361d17dc9141f4dbf1d11cd1b2fd720ea3f9c2d44c4';
  } else if (origin === '0.9.3-beta.7') {
    frozen['lib/acp-client.js'] = 'dcfa04f112101b4c7d356fca4f6b6d2d760bcef9872cce025152b6726c5268d5';
  } else if (origin === '0.9.3-beta.6') {
    frozen['lib/acp-client.js'] = '6c60a86dbb2959ee465778eccf7cbede7dc3682ffd1a47f2a66c3c08657935dc';
  } else if (origin === '0.9.3-beta.5') {
    frozen['lib/acp-client.js'] = 'f0635efdb7c9173c9feff5fc1cc5497d573507c0d6d8903b6d8544febf498dfe';
    frozen['lib/llm-adapter.js'] = '6d916af051180a44feca6cfc4f4a0e746d1c19c43375549dbbff63b3c82d31b8';
  } else {
    frozen['lib/acp-client.js'] = '0effd25a586bc245dcd3ec5c05c3f27376bc8ed22b90389b1e8cce00a0d76c42';
    frozen['lib/client.js'] = '5660efb1f1cb2900836e7a3b7c0e3888a94730e72b80268cd5d954326f9b1440';
    frozen['lib/llm-adapter.js'] = '452086286f4d52746dd1c42928687f3dbac1d3d2efba91a8ac71f63ebc457f55';
    frozen['lib/services/llm/usage-journal.js'] = '59464fdb69ea5d252e034603212bae189e80d1758b706cf8aaea2d34622c8b03';
    frozen['lib/transport/acp-rpc.js'] = 'e2a06f82b54b3e050975ebfb56653e55968bdf7ac59e7a71672bbaa1364c4eaa';
    if (origin === '0.9.3-beta.3') {
      frozen['lib/tool-bridge.js'] = 'c6ceee852fb11e6c64bc7a8fcf580ca88aeeabc156cdb894af33dcd028df1997';
    } else if (origin === '0.9.3-beta.2') {
      frozen['lib/services/llm/context-optimizer.js'] = '8c2d0e077e761b46eae9008f56cdf46ea056a669cdba901076555880cea233a2';
      frozen['lib/tool-bridge.js'] = '7bf4307596fc9c5a77ac4823a66e74e9508b20421ed960894aefd096da109efd';
      frozen['lib/llm-adapter.js'] = '452086286f4d52746dd1c42928687f3dbac1d3d2efba91a8ac71f63ebc457f55';
    } else if (origin !== '0.9.3-beta.4') {
      frozen['lib/services/llm/context-optimizer.js'] = '1eea30f715855fc76bbfc1a9674e92e96ddc4c09a2d52273c39052bf38a6021f';
      frozen['lib/tool-bridge.js'] = '12e8ead6fd5e4f5dda40589179afce59ee7e1ea4b6850aa665072f9c211b3bb8';
      frozen['lib/llm-adapter.js'] = origin === '0.9.3-beta.1'
        ? '4ed53e2ddefb91cf43ca264112e045b72f673b5fb852d8fff71bdd444c02bb55'
        : '4264dbf4f2b27863d9099e0473539644798b9a980f8f97b72b82e445db4960c0';
    }
  }
}
