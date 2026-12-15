import type { Material, WebGLProgramParametersWithUniforms } from "three";
import {
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PointsMaterial,
  ShaderLib,
  ShaderMaterial,
} from "three";
import { beforeAll, describe, expect, it } from "vitest";

import { overrideMaterialsForMRT } from "../../overrideMaterialsForMRT";
import type { ShaderName } from "../MaterialEnhancer";

import type { AnyShaderEnhancer, ShaderCases } from "./shaderCases";

const SHADER_MATERIAL_MAP: Record<ShaderName, new () => Material> = {
  basic: MeshBasicMaterial,
  lambert: MeshLambertMaterial,
  phong: MeshPhongMaterial,
  standard: MeshStandardMaterial,
  physical: MeshPhysicalMaterial,
  points: PointsMaterial,
  shader: ShaderMaterial, // Custom ShaderMaterial
};

const ALL_SHADER_TYPES = Object.keys(SHADER_MATERIAL_MAP) as ShaderName[];

function createMockShader(
  shaderType: ShaderName,
): WebGLProgramParametersWithUniforms {
  // Custom ShaderMaterial ("shader") is not in Three.js ShaderLib
  // ShaderLib only contains built-in materials: basic, lambert, phong, standard, physical, points
  // For custom ShaderMaterial, we provide a minimal shader for testing enhancer transformShader()
  if (shaderType === "shader") {
    throw new Error(
      "This test checks if the shader replacement works without any error. ShaderMaterial doesn't need this check.",
    );
  }

  // For standard Three.js materials, use ShaderLib
  const shaderDef = ShaderLib[shaderType];
  return {
    vertexShader: shaderDef.vertexShader,
    fragmentShader: shaderDef.fragmentShader,
    uniforms: { ...shaderDef.uniforms },
    defines: {},
  } as WebGLProgramParametersWithUniforms;
}

/**
 * Test helper to verify that an enhancer correctly works with its declared shaders.
 *
 * This function creates a test suite that:
 * 1. Tests that all declared shaders and props pairs in availableShaders work without throwing
 * 2. Documents which shaders are intentionally unsupported
 * 3. Verifies all markers exist in their respective transformed shaders
 *
 * The same cases compile on a WebGL2 driver in `shaderCompile.browser.test.ts`.
 */
export function testShaderCompatibility<E extends AnyShaderEnhancer>({
  enhancerName,
  createEnhancer,
  propsTests,
  markers,
}: ShaderCases<E>): void {
  describe(`${enhancerName} - ShaderLib Compatibility`, () => {
    beforeAll(() => {
      overrideMaterialsForMRT();
    });

    describe("supported shaders", () => {
      describe.each(ALL_SHADER_TYPES)(
        "should transform %s shader without errors",
        (shaderType) => {
          const testMaterial = new SHADER_MATERIAL_MAP[shaderType]();
          const testEnhancer = createEnhancer(testMaterial);

          if (!testEnhancer.availableShaders.includes(shaderType)) return;

          it.each(propsTests)("$name", ({ props }) => {
            const mockShader = createMockShader(shaderType);

            // Mount
            testEnhancer.mount(props);
            const mountShader = structuredClone(mockShader);
            expect(() => {
              testEnhancer.transformShader(mountShader);
            }).not.toThrow();

            // Update
            testEnhancer.update(props);
            const updateShader = structuredClone(mockShader);
            expect(() => {
              testEnhancer.transformShader(updateShader);
            }).not.toThrow();

            // Verify markers exist in transformed shaders
            for (const markerValue of Object.values(markers.vertex)) {
              expect(updateShader.vertexShader).toContain(markerValue);
            }
            for (const markerValue of Object.values(markers.fragment)) {
              expect(updateShader.fragmentShader).toContain(markerValue);
            }
          });
        },
      );
    });
  });
}
