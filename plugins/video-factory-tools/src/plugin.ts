import { contribute, definePlugin } from "@infinite-canvas/plugin-sdk";
import { menus, nodeTools } from "@infinite-canvas/plugin-sdk/builtin";
import { imageTaskRecoveryMenu } from "./menus";
import { whiteRefMenu } from "./white-refs";
import { videoSplitMenu } from "./video-split";
import { setup } from "./setup";
import {
  assetTool,
  audioTool,
  captureFrameTool,
  deepTool,
  desubTool,
  downloadTool,
  fullscreenTool,
  motionTool,
  outfitRefTool,
  poseRefTool,
  portraitRefTool,
  restyleTool,
  segmentTool,
  splitTool,
  superresTool,
} from "./tools";

export default definePlugin({
  setup,
  contributions: [
    contribute(nodeTools, { id: "video-factory-tools:superres", value: superresTool }),
    contribute(nodeTools, { id: "video-factory-tools:restyle", value: restyleTool }),
    contribute(nodeTools, { id: "video-factory-tools:segment", value: segmentTool }),
    contribute(nodeTools, { id: "video-factory-tools:deep", value: deepTool }),
    contribute(nodeTools, { id: "video-factory-tools:desub", value: desubTool }),
    contribute(nodeTools, { id: "video-factory-tools:audio", value: audioTool }),
    contribute(nodeTools, { id: "video-factory-tools:motion", value: motionTool }),
    contribute(nodeTools, { id: "video-factory-tools:frame", value: captureFrameTool }),
    contribute(nodeTools, { id: "video-factory-tools:split", value: splitTool }),
    contribute(nodeTools, { id: "video-factory-tools:download", value: downloadTool }),
    contribute(nodeTools, { id: "video-factory-tools:fullscreen", value: fullscreenTool }),
    contribute(nodeTools, { id: "video-factory-tools:asset", value: assetTool }),
    contribute(nodeTools, { id: "video-factory-tools:portrait-ref", value: portraitRefTool }),
    contribute(nodeTools, { id: "video-factory-tools:outfit-ref", value: outfitRefTool }),
    contribute(nodeTools, { id: "video-factory-tools:pose-ref", value: poseRefTool }),
    contribute(menus, { id: "video-factory-tools:image-task-recovery", value: imageTaskRecoveryMenu }),
    contribute(menus, { id: "video-factory-tools:white-refs", value: whiteRefMenu }),
    contribute(menus, { id: "video-factory-tools:video-split", value: videoSplitMenu }),
  ],
});
