---
name: tongyi-wanxiang
description: Generate images using Alibaba Cloud Tongyi Wanxiang wan2.6 API.
metadata:
  {
    "openclaw":
      {
        "emoji": "🎨",
        "requires": { "bins": ["uv"], "env": ["DASHSCOPE_API_KEY"] },
        "primaryEnv": "DASHSCOPE_API_KEY",
      },
  }
---

# Tongyi Wanxiang wan2.6 Image Generation

Generate images using Alibaba Cloud Tongyi Wanxiang wan2.6 API. Supports text-to-image, negative prompts, and automatic prompt extension.

## Configuration

API Key can be provided via:
1. Environment variable `DASHSCOPE_API_KEY`
2. `--api-key` argument

## Usage

### Generate Images

```bash
# Basic usage
uv run scripts/generate_image.py --prompt "a cute cat in the sunlight" --filename "cat.png"

# Specify size
uv run scripts/generate_image.py --prompt "happy new year, festive red, lanterns and fireworks" --filename "cny.png" --size "1280*720"

# Use negative prompt
uv run scripts/generate_image.py --prompt "landscape" --filename "landscape.png" --negative-prompt "people,text"

# Disable automatic prompt extension
uv run scripts/generate_image.py --prompt "minimalist landscape" --filename "simple.png" --no-prompt-extend

# Provide API Key as argument
uv run scripts/generate_image.py --prompt "landscape" --filename "landscape.png" --api-key "sk-xxx"
```

### Parameters

| Parameter | Description | Default |
|-----------|-------------|---------|
| `--prompt`, `-p` | Image description (Chinese or English) | Required |
| `--filename`, `-f` | Output filename | Required |
| `--size`, `-s` | Image size | 1280*1280 |
| `--model`, `-m` | Model version | wan2.6-t2i |
| `--negative-prompt`, `-n` | Negative prompt to exclude elements | Empty |
| `--no-prompt-extend` | Disable automatic prompt extension | Enabled |
| `--watermark` | Add watermark to image | Disabled |
| `--api-key`, `-k` | API Key (optional) | From environment |

### Supported Sizes

- `1280*1280` - Square (default)
- `720*1280` - Portrait
- `1280*720` - Landscape

## Output

The script outputs a `MEDIA:` line, which OpenClaw automatically uses to attach images in supported chat platforms (e.g., DingTalk).

## Dependencies

- `uv` (https://github.com/astral-sh/uv)
- `requests`

Dependencies are automatically managed by uv via inline script metadata.
