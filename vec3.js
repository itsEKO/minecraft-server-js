// Vec3 polyfill for prismarine-chunk 1.8
module.exports = function(x, y, z) {
  return { x, y, z, modulus: function(n) { return { x: this.x % n, y: this.y % n, z: this.z % n }; } };
};
