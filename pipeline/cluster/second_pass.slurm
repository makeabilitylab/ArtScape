#!/bin/bash
#SBATCH --job-name=vlm_secondpass
#SBATCH --account=<your_account>
#SBATCH --partition=gpu-l40s
#SBATCH --nodes=1
#SBATCH --ntasks-per-node=4
#SBATCH --mem=24G
#SBATCH --time=30:00:00
#SBATCH --requeue
#SBATCH --chdir=/path/to/artscape/pipeline
#SBATCH --output=/path/to/artscape/pipeline/cluster/outputs/vlm_secondpass_%j.out
#SBATCH --error=/path/to/artscape/pipeline/cluster/outputs/vlm_secondpass_%j.err

# Build the container once, from cluster/:  apptainer build urbanart.sif urbanart.def
# Create the log directory before submitting:  mkdir -p cluster/outputs
module load apptainer

TIMESTAMP=$(date +%m%d_%H%M)

apptainer exec --bind /path/to:/path/to /path/to/artscape/pipeline/cluster/urbanart.sif bash /path/to/artscape/pipeline/cluster/second_pass.sh &> /path/to/artscape/pipeline/cluster/outputs/vlm_secondpass_${TIMESTAMP}_${SLURM_JOB_ID}.txt