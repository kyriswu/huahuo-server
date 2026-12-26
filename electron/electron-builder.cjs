const { webOrigin } = require('./dist/links');

module.exports = {
  appId: 'cn.huahuo.desktop',
  productName: '花火',
  icon: 'assets/icon.png',
  directories: { output: 'release' },
  files: ['dist/main.js', 'dist/links.js', 'assets/icon.png', 'package.json'],
  extraMetadata: { huahuoWebOrigin: webOrigin(process.env.HUAHUO_WEB_ORIGIN, true) },
  mac: { target: 'dmg', category: 'public.app-category.productivity' },
  win: { target: 'nsis' },
};
