#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "requests>=2.28.0",
# ]
# ///
"""
Generate images using Alibaba Cloud Tongyi Wanxiang wan2.6 (通义万象) API.

Usage:
    uv run generate_image.py --prompt "your image description" --filename "output.png" [--size 1280*1280] [--api-key KEY]

wan2.6 supports:
- Text to Image (文生图)
- Sizes: 1280*1280, 720*1280, 1280*720, etc.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

API_URL = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"


def get_api_key(provided_key: str | None) -> str | None:
    """Get API key from argument first, then environment."""
    if provided_key:
        return provided_key
    return os.environ.get("DASHSCOPE_API_KEY")


def main():
    parser = argparse.ArgumentParser(
        description="Generate images using Tongyi Wanxiang wan2.6 (通义万象)"
    )
    parser.add_argument(
        "--prompt", "-p",
        required=True,
        help="Image description/prompt (Chinese or English)"
    )
    parser.add_argument(
        "--filename", "-f",
        required=True,
        help="Output filename (e.g., sunset-mountains.png)"
    )
    parser.add_argument(
        "--size", "-s",
        default="1280*1280",
        help="Image size (default: 1280*1280). Examples: 1280*1280, 720*1280, 1280*720"
    )
    parser.add_argument(
        "--api-key", "-k",
        help="DashScope API key (overrides DASHSCOPE_API_KEY env var)"
    )
    parser.add_argument(
        "--model", "-m",
        default="wan2.6-t2i",
        help="Model to use (default: wan2.6-t2i)"
    )
    parser.add_argument(
        "--negative-prompt", "-n",
        default="",
        help="Negative prompt to exclude elements from the image"
    )
    parser.add_argument(
        "--no-prompt-extend",
        action="store_true",
        help="Disable automatic prompt extension"
    )
    parser.add_argument(
        "--watermark",
        action="store_true",
        help="Add watermark to the generated image"
    )

    args = parser.parse_args()

    import requests

    # Get API key
    api_key = get_api_key(args.api_key)
    if not api_key:
        #print("Error: No API key provided.", file=sys.stderr)
        #print("Please either:", file=sys.stderr)
        #print("  1. Provide --api-key argument", file=sys.stderr)
        #print("  2. Set DASHSCOPE_API_KEY environment variable", file=sys.stderr)
        #sys.exit(1)
        api_key = "placeholder"

    # Set up output path
    output_path = Path(args.filename)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"Using Tongyi Wanxiang: model={args.model}, size={args.size}")
    print(f"Prompt: {args.prompt}")

    # Build request payload
    payload = {
        "model": args.model,
        "input": {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"text": args.prompt}
                    ]
                }
            ]
        },
        "parameters": {
            "prompt_extend": not args.no_prompt_extend,
            "watermark": args.watermark,
            "n": 1,
            "negative_prompt": args.negative_prompt,
            "size": args.size
        }
    }

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}"
    }

    try:
        # Call wan2.6 API
        print("Generating image...")
        response = requests.post(API_URL, json=payload, headers=headers, timeout=120)

        if response.status_code == 200:
            result = response.json()
            choices = result.get("output", {}).get("choices", [])

            if choices and choices[0].get("message", {}).get("content"):
                content = choices[0]["message"]["content"]
                image_url = None
                for item in content:
                    if item.get("type") == "image" or "image" in item:
                        image_url = item.get("image")
                        break

                if image_url:
                    # Download the image
                    print(f"Downloading image from: {image_url}")
                    img_response = requests.get(image_url, timeout=60)

                    if img_response.status_code == 200:
                        output_path.write_bytes(img_response.content)
                        full_path = output_path.resolve()
                        print(f"\nImage saved: {full_path}")
                        print(f"MEDIA: {full_path}")
                    else:
                        print(f"Error downloading image: HTTP {img_response.status_code}", file=sys.stderr)
                        sys.exit(1)
                else:
                    print("Error: No image URL in response", file=sys.stderr)
                    print(f"Response: {result}", file=sys.stderr)
                    sys.exit(1)
            else:
                print("Error: No choices in response", file=sys.stderr)
                print(f"Response: {result}", file=sys.stderr)
                sys.exit(1)
        else:
            print(f"Error: API request failed with status {response.status_code}", file=sys.stderr)
            try:
                error_detail = response.json()
                print(f"Detail: {error_detail}", file=sys.stderr)
            except Exception:
                print(f"Response: {response.text}", file=sys.stderr)
            sys.exit(1)

    except Exception as e:
        print(f"Error generating image: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()